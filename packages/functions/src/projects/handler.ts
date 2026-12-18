import { DescribeExecutionCommand, SFNClient } from '@aws-sdk/client-sfn';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  REGION,
  appUrlFor,
  estimateMonthlyCost,
  sumCosts,
  type GetProjectResponse,
  type ListAuditResponse,
  type ListProjectsResponse,
  type Plan,
  type ProgressResponse,
  type Project,
  type Resource,
} from '@antraal/core';
import { docClient, tableName } from '../lib/db';
import { BadRequestError, apiError, callerId, json, parseJsonBody } from '../lib/http';
import { newId } from '../lib/ids';
import { DynamoRepo, InvalidCursorError, type Repo } from '../lib/repo';
import { buildProgress } from './progress';
import { parseCreateProject } from './validate';

/**
 * Dashboard routes (Cognito JWT required):
 *   GET  /projects                       list with estimated costs
 *   POST /projects                       create from reviewed discovery results
 *   GET  /projects/{projectId}           project + resources + latest plan
 *   GET  /projects/{projectId}/audit     audit log, newest first (?cursor=&limit=)
 *   GET  /projects/{projectId}/progress  sleep progress per resource
 *
 * Env: TABLE_NAME. IAM: dynamodb Scan/Query/GetItem/PutItem/BatchWriteItem on the table,
 * states:DescribeExecution on the SleepProject state machine's executions.
 */

export interface ProjectsDeps {
  repo: Repo;
  sfn: Pick<SFNClient, 'send'>;
  now: () => Date;
  newId: () => string;
}

let defaults: ProjectsDeps | undefined;
function defaultDeps(): ProjectsDeps {
  defaults ??= {
    repo: new DynamoRepo(docClient(), tableName()),
    sfn: new SFNClient({ region: process.env['AWS_REGION'] ?? REGION }),
    now: () => new Date(),
    newId,
  };
  return defaults;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Costs are recomputed on read, so prices filled in later show up everywhere. */
function withCurrentCosts(resources: Resource[]): Resource[] {
  return resources.map((r) => ({ ...r, estMonthlyCost: estimateMonthlyCost(r) }));
}

function awakeCost(resources: Resource[]): number | null {
  return sumCosts(resources.filter((r) => r.category !== 'unsupported').map((r) => r.estMonthlyCost));
}

function latest(plans: Plan[]): Plan | null {
  return [...plans].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
}

async function listProjects(deps: ProjectsDeps): Promise<ListProjectsResponse> {
  const projects = await deps.repo.listProjects();
  const summaries = await Promise.all(
    projects.map(async (p) => {
      const bundle = await deps.repo.getProjectBundle(p.projectId);
      const resources = withCurrentCosts(bundle?.resources ?? []);
      const plan = latest(bundle?.plans ?? []);
      return {
        projectId: p.projectId,
        name: p.name,
        status: p.status,
        estMonthlyCostAwake: awakeCost(resources),
        estMonthlyCostAsleep: plan?.costAfter ?? null,
        wakeLinkPath: `/w/${p.projectId}`,
        currentAppUrl: p.currentAppUrl,
      };
    }),
  );
  return { projects: summaries };
}

async function createProject(event: APIGatewayProxyEventV2, deps: ProjectsDeps) {
  const req = parseCreateProject(parseJsonBody(event));
  const now = deps.now().toISOString();
  const projectId = deps.newId();

  // While awake, the app lives on the instance's current public IP (if there is exactly one instance).
  const instances = req.resources.filter((r) => r.details.kind === 'ec2-instance');
  const host = instances.length === 1 && instances[0]!.details.kind === 'ec2-instance' ? instances[0]!.details.publicIp : null;

  const project: Project = {
    projectId,
    name: req.name,
    status: 'awake',
    appScheme: req.appScheme,
    appPort: req.appPort,
    appPath: req.appPath,
    healthCheckPort: req.healthCheckPort,
    healthCheckPath: req.healthCheckPath,
    currentAppUrl: host ? appUrlFor(req, host) : null,
    activePlanId: null,
    autoSleepHours: null,
    lastVisitAt: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
  };
  const resources: Resource[] = req.resources.map((r) => ({ ...r, projectId }));
  if ((await deps.repo.createProject(project, resources)) === 'exists') {
    return apiError(409, 'conflict', 'Please try again.');
  }
  await deps.repo.writeAudit({
    projectId,
    timestamp: now,
    auditId: deps.newId(),
    actor: callerId(event) ?? 'user:unknown',
    action: 'CreateProject',
    resourceId: null,
    result: 'success',
    before: null,
    after: { name: project.name, resourceCount: resources.length },
    details: null,
  });
  return json(201, { projectId });
}

async function getProject(projectId: string, deps: ProjectsDeps) {
  const bundle = await deps.repo.getProjectBundle(projectId);
  if (!bundle) return apiError(404, 'not-found', 'Project not found.');
  const body: GetProjectResponse = {
    project: bundle.project,
    resources: withCurrentCosts(bundle.resources),
    latestPlan: latest(bundle.plans),
  };
  return json(200, body);
}

async function listAudit(projectId: string, event: APIGatewayProxyEventV2, deps: ProjectsDeps) {
  if (!(await deps.repo.getProject(projectId))) return apiError(404, 'not-found', 'Project not found.');
  const limitRaw = Number(event.queryStringParameters?.['limit'] ?? 50);
  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;
  const page = await deps.repo.listAudit(projectId, limit, event.queryStringParameters?.['cursor'] ?? null);
  const body: ListAuditResponse = page;
  return json(200, body);
}

async function getProgress(projectId: string, deps: ProjectsDeps) {
  const project = await deps.repo.getProject(projectId);
  if (!project) return apiError(404, 'not-found', 'Project not found.');
  const plan = project.activePlanId ? await deps.repo.getPlan(projectId, project.activePlanId) : null;

  let executionStatus: ProgressResponse['executionStatus'] = null;
  if (plan?.executionArn) {
    try {
      const exec = await deps.sfn.send(new DescribeExecutionCommand({ executionArn: plan.executionArn }));
      executionStatus = (exec.status as ProgressResponse['executionStatus']) ?? null;
    } catch (e) {
      // Step Functions forgets old executions, and all of them when the state machine is replaced.
      if ((e as { name?: string }).name !== 'ExecutionDoesNotExist') throw e;
      executionStatus = statusFromPlan(plan) === 'RUNNING' ? 'ABORTED' : statusFromPlan(plan);
    }
  } else if (plan) {
    executionStatus = statusFromPlan(plan); // approved, execution starting
  }
  const audits = plan?.approvedAt ? await deps.repo.auditSince(projectId, plan.approvedAt) : [];
  return json(200, buildProgress({ plan, projectStatus: project.status, audits, executionStatus }));
}

/** What the stored plan says about its run, when Step Functions cannot tell. */
function statusFromPlan(plan: Plan): ProgressResponse['executionStatus'] {
  switch (plan.state) {
    case 'draft':
      return null;
    case 'approved':
    case 'executing':
      return 'RUNNING';
    case 'completed':
    case 'partially-failed':
      return 'SUCCEEDED';
    case 'failed':
      return 'FAILED';
  }
}

export async function handleProjects(event: APIGatewayProxyEventV2, deps: ProjectsDeps = defaultDeps()): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const projectId = event.pathParameters?.['projectId'];
    if (projectId !== undefined && !ID.test(projectId)) return apiError(404, 'not-found', 'Project not found.');
    switch (event.routeKey) {
      case 'GET /projects':
        return json(200, await listProjects(deps));
      case 'POST /projects':
        return await createProject(event, deps);
      case 'GET /projects/{projectId}':
        return await getProject(projectId!, deps);
      case 'GET /projects/{projectId}/audit':
        return await listAudit(projectId!, event, deps);
      case 'GET /projects/{projectId}/progress':
        return await getProgress(projectId!, deps);
      default:
        return apiError(404, 'not-found', 'Route not found.');
    }
  } catch (e) {
    if (e instanceof BadRequestError || e instanceof InvalidCursorError) return apiError(400, 'bad-request', e.message);
    console.error('projects handler failed', e);
    return apiError(500, 'internal', 'Something went wrong. Check the Lambda logs.');
  }
}

export const handler = (event: APIGatewayProxyEventV2) => handleProjects(event);
