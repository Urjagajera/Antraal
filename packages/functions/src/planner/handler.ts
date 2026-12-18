import { EC2Client } from '@aws-sdk/client-ec2';
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from 'aws-lambda';
import {
  DESTRUCTIVE_ACTION_KINDS,
  REGION,
  SafetyError,
  approvePlan,
  buildPlan,
  canPlanSleep,
  isSystemResource,
  type ApprovePlanResponse,
  type CreatePlanResponse,
  type Project,
  type Resource,
} from '@antraal/core';
import { accountIdFromArn } from '../discovery/arn';
import { refreshResources } from '../discovery/refresh';
import { docClient, tableName } from '../lib/db';
import { apiError, callerId, json } from '../lib/http';
import { newId } from '../lib/ids';
import { DynamoRepo, type Repo } from '../lib/repo';

/**
 * Sleep plan routes (Cognito JWT required):
 *   POST /projects/{projectId}/plans                     build a dry-run plan (changes nothing in AWS)
 *   GET  /projects/{projectId}/plans/{planId}            read a plan
 *   POST /projects/{projectId}/plans/{planId}/approve    approve it and start the SleepProject workflow
 *
 * Safety (CLAUDE.md §5): only a draft plan of an awake project can be approved, once (atomic
 * DynamoDB transaction); no action may target an antraal:system resource; the workflow gets
 * only { projectId, planId } and must re-check every action against the stored approved plan.
 *
 * Env: TABLE_NAME, SLEEP_STATE_MACHINE_ARN. IAM: dynamodb Query/GetItem/PutItem/UpdateItem/
 * BatchWriteItem on the table (TransactWriteItems uses UpdateItem), states:StartExecution on
 * SleepProject, ec2:DescribeInstances/DescribeVolumes/DescribeAddresses (read the live state).
 */

export interface PlannerDeps {
  repo: Repo;
  sfn: Pick<SFNClient, 'send'>;
  /** Live resources from AWS (discovery/refresh.ts). */
  refresh: (projectId: string, saved: Resource[]) => Promise<Resource[]>;
  stateMachineArn: string;
  now: () => Date;
  newId: () => string;
}

let defaults: PlannerDeps | undefined;
function defaultDeps(functionArn: string): PlannerDeps {
  const region = process.env['AWS_REGION'] ?? REGION;
  if (defaults) return defaults;
  const clients = { ec2: new EC2Client({ region }), tagging: new ResourceGroupsTaggingAPIClient({ region }) };
  defaults = {
    repo: new DynamoRepo(docClient(), tableName()),
    sfn: new SFNClient({ region }),
    refresh: (projectId, saved) => refreshResources(projectId, saved, clients, { region, accountId: accountIdFromArn(functionArn) }),
    stateMachineArn: process.env['SLEEP_STATE_MACHINE_ARN'] ?? '',
    now: () => new Date(),
    newId,
  };
  return defaults;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function cannotPlan(project: Project): string {
  return project.status === 'error'
    ? 'The last wake failed, so the project is still asleep. Open its wake link and press "Try again".'
    : `The project is ${project.status}; only an awake project can be put to sleep.`;
}

async function createPlan(projectId: string, event: APIGatewayProxyEventV2, deps: PlannerDeps) {
  const bundle = await deps.repo.getProjectBundle(projectId);
  if (!bundle) return apiError(404, 'not-found', 'Project not found.');
  if (!canPlanSleep(bundle.project)) return apiError(409, 'conflict', cannotPlan(bundle.project));
  const resources = await deps.refresh(projectId, bundle.resources);
  if (bundle.project.status === 'error') {
    // A wake only restores the instances of the last plan, so a new plan must not leave behind
    // instances the failed sleep already terminated.
    const live = new Set(resources.map((r) => r.resourceId));
    const last = bundle.plans.find((p) => p.planId === bundle.project.activePlanId);
    const slept = (last?.actions ?? []).filter((a) => a.kind === 'ec2-image-and-terminate' && !live.has(a.resourceId));
    if (slept.length > 0) {
      return apiError(
        409,
        'conflict',
        `The last sleep already terminated ${slept.map((a) => a.resourceId).join(', ')}. A new plan would leave it out of the next wake, so none was made. Its AMI is kept; see the audit log.`,
      );
    }
  }
  await deps.repo.replaceResources(projectId, bundle.resources, resources);
  const now = deps.now().toISOString();
  const plan = buildPlan({ projectId, planId: deps.newId(), resources, now });
  await deps.repo.putPlan(plan);
  await deps.repo.writeAudit({
    projectId,
    timestamp: now,
    auditId: deps.newId(),
    actor: callerId(event) ?? 'user:unknown',
    action: 'CreatePlan',
    resourceId: null,
    result: 'success',
    before: null,
    after: { planId: plan.planId, actions: plan.actions.length, dryRun: true },
    details: 'Dry run: nothing was changed.',
  });
  const body: CreatePlanResponse = { plan };
  return json(201, body);
}

async function getPlan(projectId: string, planId: string, deps: PlannerDeps) {
  const plan = await deps.repo.getPlan(projectId, planId);
  if (!plan) return apiError(404, 'not-found', 'Plan not found.');
  return json(200, { plan });
}

async function approve(projectId: string, planId: string, event: APIGatewayProxyEventV2, deps: PlannerDeps) {
  const actor = callerId(event);
  if (!actor) return apiError(401, 'unauthorized', 'Sign in to approve a plan.');
  if (!deps.stateMachineArn) {
    console.error('SLEEP_STATE_MACHINE_ARN is not set');
    return apiError(500, 'internal', 'The sleep workflow is not configured.');
  }

  const bundle = await deps.repo.getProjectBundle(projectId);
  const stored = bundle?.plans.find((p) => p.planId === planId);
  if (!bundle || !stored) return apiError(404, 'not-found', 'Plan not found.');

  // An older draft may describe resources that no longer exist (e.g. from before a wake).
  if (stored.state === 'draft' && bundle.plans.some((p) => p.createdAt > stored.createdAt)) {
    return apiError(409, 'conflict', 'There is a newer plan for this project. Open the latest plan, or make a new one.');
  }

  // Safety rule 4, checked again at approval: no destructive action may touch Antraal itself.
  const systemIds = new Set(bundle.resources.filter((r) => isSystemResource(r.tags)).map((r) => r.resourceId));
  const bad = stored.actions.find((a) => DESTRUCTIVE_ACTION_KINDS.includes(a.kind) && systemIds.has(a.resourceId));
  if (bad) return apiError(409, 'system-resource', `${bad.resourceId} belongs to Antraal and cannot be put to sleep.`);
  if (!canPlanSleep(bundle.project)) return apiError(409, 'conflict', cannotPlan(bundle.project));

  const now = deps.now().toISOString();
  let approved;
  try {
    approved = approvePlan(stored, actor, now);
  } catch (e) {
    if (e instanceof SafetyError) return apiError(409, 'conflict', e.message);
    throw e;
  }
  if ((await deps.repo.approve(approved, now, bundle.project.status)) === 'conflict') {
    return apiError(409, 'conflict', 'This plan was already approved, or the project changed. Reload and try again.');
  }

  let executionArn: string;
  try {
    // A fixed execution name makes a retried start idempotent: Step Functions refuses a second run.
    const res = await deps.sfn.send(
      new StartExecutionCommand({
        stateMachineArn: deps.stateMachineArn,
        name: `sleep-${projectId}-${planId}`,
        input: JSON.stringify({ projectId, planId }),
      }),
    );
    executionArn = res.executionArn!;
  } catch (e) {
    console.error('StartExecution failed', e);
    await deps.repo.markApprovalFailed(projectId, planId, now);
    await deps.repo.writeAudit({
      projectId,
      timestamp: now,
      auditId: deps.newId(),
      actor,
      action: 'ApprovePlan',
      resourceId: null,
      result: 'failure',
      before: { state: 'draft' },
      after: { state: 'failed' },
      details: 'The plan was approved but the sleep workflow could not start. Nothing was changed in AWS.',
    });
    return apiError(500, 'internal', 'The sleep workflow could not start. Nothing was changed. Make a new plan to try again.');
  }

  // The sleep is running now: a bookkeeping problem must not be reported as "not started".
  await bestEffort('save the execution ARN', deps.repo.markPlanExecuting(projectId, planId, executionArn));
  await bestEffort('write the approval audit entry', deps.repo.writeAudit({
    projectId,
    timestamp: now,
    auditId: deps.newId(),
    actor,
    action: 'ApprovePlan',
    resourceId: null,
    result: 'success',
    before: { state: 'draft', projectStatus: bundle.project.status },
    after: { state: 'executing', projectStatus: 'sleeping-in-progress', executionArn },
    details: null,
  }));
  const body: ApprovePlanResponse = { plan: { ...approved, state: 'executing', executionArn }, executionArn };
  return json(200, body);
}

async function bestEffort(what: string, work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (e) {
    console.error(`could not ${what}`, e);
  }
}

export async function handlePlanner(event: APIGatewayProxyEventV2, deps: PlannerDeps): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const projectId = event.pathParameters?.['projectId'] ?? '';
    const planId = event.pathParameters?.['planId'];
    if (!ID.test(projectId) || (planId !== undefined && !ID.test(planId))) return apiError(404, 'not-found', 'Not found.');
    switch (event.routeKey) {
      case 'POST /projects/{projectId}/plans':
        return await createPlan(projectId, event, deps);
      case 'GET /projects/{projectId}/plans/{planId}':
        return await getPlan(projectId, planId!, deps);
      case 'POST /projects/{projectId}/plans/{planId}/approve':
        return await approve(projectId, planId!, event, deps);
      default:
        return apiError(404, 'not-found', 'Route not found.');
    }
  } catch (e) {
    console.error('planner handler failed', e);
    return apiError(500, 'internal', 'Something went wrong. Check the Lambda logs.');
  }
}

export const handler = (event: APIGatewayProxyEventV2, context: Context) =>
  handlePlanner(event, defaultDeps(context.invokedFunctionArn));
