import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Project, Resource } from '@antraal/core';
import { demoProject } from '../../../core/src/testFixtures';
import { MemoryRepo } from '../lib/memoryRepo';
import { handlePlanner, type PlannerDeps } from './handler';

const sfn = mockClient(SFNClient);
const NOW = new Date('2026-12-18T06:00:00.000Z');
const ARN = 'arn:aws:states:ap-south-1:111122223333:stateMachine:SleepProject';

function event(routeKey: string, path: Record<string, string>, signedIn = true): APIGatewayProxyEventV2 {
  return {
    routeKey,
    pathParameters: path,
    body: '{}',
    isBase64Encoded: false,
    requestContext: signedIn ? { authorizer: { jwt: { claims: { sub: 'admin-1' } } } } : {},
  } as unknown as APIGatewayProxyEventV2;
}

function project(status: Project['status'] = 'awake'): Project {
  return {
    projectId: 'demo', name: 'Notes app', status, appScheme: 'http', appPort: 80, appPath: '/', healthCheckPort: 80,
    healthCheckPath: '/', currentAppUrl: null, activePlanId: null, autoSleepHours: null, lastVisitAt: null,
    errorMessage: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
  };
}

let repo: MemoryRepo;
let deps: PlannerDeps;
let n = 0;
beforeEach(async () => {
  sfn.reset();
  repo = new MemoryRepo();
  await repo.createProject(project(), demoProject());
  deps = { repo, sfn: new SFNClient({}), refresh: async (_id, saved) => saved, stateMachineArn: ARN, now: () => NOW, newId: () => `id${++n}` };
});

const body = (r: { body?: string }) => JSON.parse(r.body ?? '{}');
async function draft(): Promise<string> {
  const r = await handlePlanner(event('POST /projects/{projectId}/plans', { projectId: 'demo' }), deps);
  expect(r.statusCode).toBe(201);
  return body(r).plan.planId;
}
const approve = (planId: string, signedIn = true) =>
  handlePlanner(event('POST /projects/{projectId}/plans/{planId}/approve', { projectId: 'demo', planId }, signedIn), deps);

describe('planner handler', () => {
  it('builds a dry-run plan without calling AWS', async () => {
    const planId = await draft();
    const plan = (await repo.getPlan('demo', planId))!;
    expect(plan.state).toBe('draft');
    expect(plan.actions.map((a) => a.kind)).toContain('ec2-image-and-terminate');
    expect(sfn.calls()).toHaveLength(0);
    expect(repo.audit.at(-1)).toMatchObject({ action: 'CreatePlan', details: 'Dry run: nothing was changed.' });
    const got = await handlePlanner(event('GET /projects/{projectId}/plans/{planId}', { projectId: 'demo', planId }), deps);
    expect(body(got).plan.planId).toBe(planId);
  });

  it('approves once and starts exactly one sleep workflow', async () => {
    sfn.on(StartExecutionCommand).resolves({ executionArn: `${ARN}:run1` });
    const planId = await draft();
    const r = await approve(planId);
    expect(r.statusCode).toBe(200);
    expect(body(r)).toMatchObject({ executionArn: `${ARN}:run1`, plan: { state: 'executing', approvedBy: 'user:admin-1' } });

    const call = sfn.commandCalls(StartExecutionCommand)[0]!.args[0].input;
    expect(call).toMatchObject({ stateMachineArn: ARN, name: `sleep-demo-${planId}` });
    expect(JSON.parse(call.input!)).toEqual({ projectId: 'demo', planId });
    expect(repo.projects.get('demo')).toMatchObject({ status: 'sleeping-in-progress', activePlanId: planId });
    expect(repo.audit.at(-1)).toMatchObject({ action: 'ApprovePlan', result: 'success' });

    // Double click: refused, no second workflow.
    expect((await approve(planId)).statusCode).toBe(409);
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(1);
  });

  it('refuses approval when not signed in, when the project is not awake, or for a system resource', async () => {
    const planId = await draft();
    expect((await approve(planId, false)).statusCode).toBe(401);

    repo.projects.get('demo')!.status = 'sleeping';
    expect((await approve(planId)).statusCode).toBe(409);
    expect((await handlePlanner(event('POST /projects/{projectId}/plans', { projectId: 'demo' }), deps)).statusCode).toBe(409);
    repo.projects.get('demo')!.status = 'awake';

    // A resource re-tagged as Antraal's own after the plan was made.
    const resources = repo.resources.get('demo')! as Resource[];
    resources.find((r) => r.resourceId === 'i-app')!.tags = { 'antraal:system': 'true' };
    const r = await approve(planId);
    expect(r.statusCode).toBe(409);
    expect(body(r).error.code).toBe('system-resource');
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('plans the instance that runs now, not the one saved at creation', async () => {
    const live = demoProject()
      .filter((r) => r.type !== 'elastic-ip')
      .map((r) => (r.resourceId === 'i-app' ? { ...r, resourceId: 'i-woken' } : r));
    const planId = body(
      await handlePlanner(event('POST /projects/{projectId}/plans', { projectId: 'demo' }), { ...deps, refresh: async () => live }),
    ).plan.planId;
    const ids = (await repo.getPlan('demo', planId))!.actions.map((a) => a.resourceId);
    expect(ids).toContain('i-woken');
    expect(ids).not.toContain('i-app');
    expect(repo.resources.get('demo')!.map((r) => r.resourceId)).not.toContain('i-app');
  });

  it('makes no plan when AWS cannot be read', async () => {
    const refresh = async () => Promise.reject(new Error('Throttled'));
    const r = await handlePlanner(event('POST /projects/{projectId}/plans', { projectId: 'demo' }), { ...deps, refresh });
    expect(r.statusCode).toBe(500);
    expect(repo.plans.size).toBe(0);
  });

  it('refuses an older draft once a newer plan exists', async () => {
    sfn.on(StartExecutionCommand).resolves({ executionArn: `${ARN}:run1` });
    const old = await draft();
    deps = { ...deps, now: () => new Date(NOW.getTime() + 60_000) };
    const latest = await draft();
    const r = await approve(old);
    expect(r.statusCode).toBe(409);
    expect(body(r).error.message).toContain('newer plan');
    expect((await approve(latest)).statusCode).toBe(200);
  });

  it('reports success when the sleep started but saving the execution ARN failed', async () => {
    sfn.on(StartExecutionCommand).resolves({ executionArn: `${ARN}:run1` });
    const planId = await draft();
    repo.markPlanExecuting = async () => Promise.reject(new Error('throttled'));
    expect((await approve(planId)).statusCode).toBe(200);
    expect(repo.projects.get('demo')!.status).toBe('sleeping-in-progress');
  });

  it('lets the owner plan and approve again after a failed sleep', async () => {
    sfn.on(StartExecutionCommand).resolves({ executionArn: `${ARN}:run1` });
    const first = await draft();
    Object.assign(repo.plans.get(`demo/${first}`)!, { state: 'partially-failed' });
    Object.assign(repo.projects.get('demo')!, { status: 'error', activePlanId: first, errorMessage: 'AMI failed.' });
    deps = { ...deps, now: () => new Date(NOW.getTime() + 60_000) };
    const second = await draft();
    expect((await approve(second)).statusCode).toBe(200);
    expect(repo.projects.get('demo')).toMatchObject({ status: 'sleeping-in-progress', activePlanId: second, errorMessage: null });
  });

  it('makes no new plan when the failed sleep already terminated an instance', async () => {
    const first = await draft();
    Object.assign(repo.projects.get('demo')!, { status: 'error', activePlanId: first });
    const refresh = async (_id: string, saved: Resource[]) => saved.filter((r) => r.resourceId !== 'i-app');
    const r = await handlePlanner(event('POST /projects/{projectId}/plans', { projectId: 'demo' }), { ...deps, refresh });
    expect(r.statusCode).toBe(409);
    expect(body(r).error.message).toContain('i-app');
    expect(repo.plans.size).toBe(1);
  });

  it('refuses a new plan after a failed wake, so "Try again" keeps working', async () => {
    Object.assign(repo.projects.get('demo')!, { status: 'error', activePlanId: 'p1', wakePlanId: 'p1' });
    const r = await handlePlanner(event('POST /projects/{projectId}/plans', { projectId: 'demo' }), deps);
    expect(r.statusCode).toBe(409);
    expect(body(r).error.message).toContain('Try again');
  });

  it('rolls back to awake if the workflow cannot start', async () => {
    sfn.on(StartExecutionCommand).rejects(new Error('AccessDenied'));
    const planId = await draft();
    const r = await approve(planId);
    expect(r.statusCode).toBe(500);
    expect((await repo.getPlan('demo', planId))!.state).toBe('failed');
    expect(repo.projects.get('demo')!.status).toBe('awake');
    expect(repo.audit.at(-1)).toMatchObject({ action: 'ApprovePlan', result: 'failure' });
  });

  it('returns 404 for unknown plans and bad IDs', async () => {
    expect((await approve('nope')).statusCode).toBe(404);
    expect((await handlePlanner(event('GET /projects/{projectId}/plans/{planId}', { projectId: 'demo', planId: 'a#b' }), deps)).statusCode).toBe(404);
  });
});
