import { DescribeExecutionCommand, SFNClient } from '@aws-sdk/client-sfn';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildPlan, type AuditEntry, type ProgressResponse } from '@antraal/core';
import { demoProject } from '../../../core/src/testFixtures';
import { MemoryRepo } from '../lib/memoryRepo';
import { decodeCursor, encodeCursor, InvalidCursorError } from '../lib/repo';
import { handleProjects, type ProjectsDeps } from './handler';
import { SLEEP_WORKFLOW_ACTOR, buildProgress } from './progress';

const sfn = mockClient(SFNClient);
const NOW = new Date('2026-12-18T06:00:00.000Z');

function event(routeKey: string, opts: { projectId?: string; body?: unknown; query?: Record<string, string> } = {}): APIGatewayProxyEventV2 {
  return {
    routeKey,
    pathParameters: opts.projectId ? { projectId: opts.projectId } : undefined,
    queryStringParameters: opts.query,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: { sub: 'admin-1' } } } },
  } as unknown as APIGatewayProxyEventV2;
}

const createBody = () => ({
  name: 'Notes app',
  appScheme: 'http',
  appPort: 80,
  appPath: '/',
  healthCheckPort: 80,
  healthCheckPath: '/health',
  resources: demoProject().map(({ projectId: _p, ...r }) => r),
});

let repo: MemoryRepo;
let deps: ProjectsDeps;
let n = 0;
beforeEach(() => {
  sfn.reset();
  repo = new MemoryRepo();
  deps = { repo, sfn: new SFNClient({}), now: () => NOW, newId: () => `id${++n}` };
});

const body = (r: { body?: string }) => JSON.parse(r.body ?? '{}');

describe('projects handler', () => {
  it('creates, lists and reads a project', async () => {
    const created = await handleProjects(event('POST /projects', { body: createBody() }), deps);
    expect(created.statusCode).toBe(201);
    const { projectId } = body(created);

    const project = repo.projects.get(projectId)!;
    expect(project).toMatchObject({ status: 'awake', currentAppUrl: 'http://13.0.0.1/', createdAt: NOW.toISOString() });
    expect(repo.audit).toHaveLength(1);
    expect(repo.audit[0]).toMatchObject({ action: 'CreateProject', actor: 'user:admin-1', result: 'success' });

    const list = body(await handleProjects(event('GET /projects'), deps));
    expect(list.projects).toEqual([expect.objectContaining({ projectId, name: 'Notes app', wakeLinkPath: `/w/${projectId}` })]);

    const got = body(await handleProjects(event('GET /projects/{projectId}', { projectId }), deps));
    expect(got.resources).toHaveLength(6);
    expect(got.latestPlan).toBeNull();
  });

  it('recomputes category and cost on the server instead of trusting the browser', async () => {
    const b = createBody();
    b.resources[0] = { ...b.resources[0]!, category: 'near-zero', supported: false, estMonthlyCost: 0 };
    const { projectId } = body(await handleProjects(event('POST /projects', { body: b }), deps));
    const ec2 = repo.resources.get(projectId)!.find((r) => r.type === 'ec2-instance')!;
    expect(ec2).toMatchObject({ category: 'supported', supported: true });
  });

  it('refuses Antraal system resources and bad input', async () => {
    const sys = createBody();
    sys.resources[0] = { ...sys.resources[0]!, tags: { 'antraal:system': 'true' } };
    const r1 = await handleProjects(event('POST /projects', { body: sys }), deps);
    expect(r1.statusCode).toBe(400);
    expect(body(r1).error.message).toContain('belongs to Antraal');

    for (const bad of [
      { ...createBody(), name: '' },
      { ...createBody(), appScheme: 'ftp' },
      { ...createBody(), appPort: 70000 },
      { ...createBody(), appPath: 'no-slash' },
      { ...createBody(), resources: [] },
      { ...createBody(), resources: [createBody().resources[0], createBody().resources[0]] },
    ]) {
      expect((await handleProjects(event('POST /projects', { body: bad }), deps)).statusCode).toBe(400);
    }
    expect(repo.projects.size).toBe(0);
  });

  it('returns 404 for unknown or malformed project IDs', async () => {
    expect((await handleProjects(event('GET /projects/{projectId}', { projectId: 'nope' }), deps)).statusCode).toBe(404);
    expect((await handleProjects(event('GET /projects/{projectId}', { projectId: 'a#b' }), deps)).statusCode).toBe(404);
    expect((await handleProjects(event('GET /projects/{projectId}/audit', { projectId: 'nope' }), deps)).statusCode).toBe(404);
  });

  it('pages through the audit log, newest first', async () => {
    const { projectId } = body(await handleProjects(event('POST /projects', { body: createBody() }), deps));
    for (let i = 0; i < 4; i++) {
      await repo.writeAudit({
        projectId, timestamp: `2026-12-18T07:0${i}:00.000Z`, auditId: `a${i}`, actor: 'user:admin-1',
        action: `Step${i}`, resourceId: null, result: 'success', before: null, after: null, details: null,
      });
    }
    const p1 = body(await handleProjects(event('GET /projects/{projectId}/audit', { projectId, query: { limit: '3' } }), deps));
    expect(p1.entries.map((e: AuditEntry) => e.action)).toEqual(['Step3', 'Step2', 'Step1']);
    const p2 = body(await handleProjects(event('GET /projects/{projectId}/audit', { projectId, query: { limit: '3', cursor: p1.nextCursor } }), deps));
    expect(p2.entries.map((e: AuditEntry) => e.action)).toEqual(['Step0', 'CreateProject']);
    expect(p2.nextCursor).toBeNull();
    const bad = await handleProjects(event('GET /projects/{projectId}/audit', { projectId, query: { cursor: 'x' } }), deps);
    expect(bad.statusCode).toBe(400);
  });

  it('still shows progress when Step Functions has forgotten the execution', async () => {
    sfn.on(DescribeExecutionCommand).rejects(Object.assign(new Error('gone'), { name: 'ExecutionDoesNotExist' }));
    const { projectId } = body(await handleProjects(event('POST /projects', { body: createBody() }), deps));
    const plan = buildPlan({ projectId, planId: 'p1', resources: demoProject(), now: NOW.toISOString() });
    await repo.putPlan({ ...plan, state: 'completed', approvedAt: NOW.toISOString(), approvedBy: 'user:admin-1', executionArn: 'arn:old' });
    Object.assign(repo.projects.get(projectId)!, { status: 'sleeping', activePlanId: 'p1' });
    const r = await handleProjects(event('GET /projects/{projectId}/progress', { projectId }), deps);
    expect(r.statusCode).toBe(200);
    expect(body(r).executionStatus).toBe('SUCCEEDED');
  });

  it('reports progress from workflow audit entries and the execution status', async () => {
    const { projectId } = body(await handleProjects(event('POST /projects', { body: createBody() }), deps));
    const plan = buildPlan({ projectId, planId: 'p1', resources: repo.resources.get(projectId)!, now: NOW.toISOString() });
    await repo.putPlan(plan);
    await repo.approve({ ...plan, approvedAt: NOW.toISOString(), approvedBy: 'user:admin-1' }, NOW.toISOString(), 'awake');
    await repo.markPlanExecuting(projectId, 'p1', 'arn:aws:states:ap-south-1:1:execution:Sleep:x');
    const step = (resourceId: string, action: string, at: string, result: AuditEntry['result'] = 'success') =>
      repo.writeAudit({ projectId, timestamp: at, auditId: `${resourceId}-${action}`, actor: SLEEP_WORKFLOW_ACTOR, action, resourceId, result, before: null, after: null, details: result === 'failure' ? 'CreateSnapshot failed' : null });
    await step('i-app', 'save-config', '2026-12-18T06:00:01.000Z');
    await step('i-app', 'create-restore-point', '2026-12-18T06:00:02.000Z');
    await step('vol-orphan', 'save-config', '2026-12-18T06:00:03.000Z');
    await step('vol-orphan', 'create-restore-point', '2026-12-18T06:00:04.000Z', 'failure');
    await step('eipalloc-1', 'save-config', '2026-12-18T06:00:05.000Z');
    await step('eipalloc-1', 'delete', '2026-12-18T06:00:06.000Z');

    sfn.on(DescribeExecutionCommand).resolves({ status: 'RUNNING' });
    const p: ProgressResponse = body(await handleProjects(event('GET /projects/{projectId}/progress', { projectId }), deps));
    expect(p.executionStatus).toBe('RUNNING');
    expect(p.projectStatus).toBe('sleeping-in-progress');
    const by = Object.fromEntries(p.resources.map((r) => [r.resourceId, r]));
    expect(by['i-app']).toMatchObject({ step: 'restore-point-ready', status: 'running' });
    expect(by['vol-orphan']).toMatchObject({ step: 'create-restore-point', status: 'failed', message: 'CreateSnapshot failed' });
    expect(by['eipalloc-1']).toMatchObject({ step: 'delete', status: 'succeeded' });
    expect(by['vol-root']).toBeUndefined(); // covered by the AMI, no steps of its own
  });
});

describe('buildProgress', () => {
  it('is empty before any approval', () => {
    expect(buildProgress({ plan: null, projectStatus: 'awake', audits: [], executionStatus: null })).toEqual({
      projectStatus: 'awake', executionArn: null, executionStatus: null, resources: [],
    });
  });
});

describe('audit cursor', () => {
  it('round-trips and refuses keys from another project', () => {
    const c = encodeCursor({ PK: 'PROJECT#p1', SK: 'AUDIT#2026#x' });
    expect(decodeCursor(c, 'p1')).toEqual({ PK: 'PROJECT#p1', SK: 'AUDIT#2026#x' });
    expect(() => decodeCursor(c, 'p2')).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encodeCursor({ PK: 'PROJECT#p1', SK: 'META' }), 'p1')).toThrow(InvalidCursorError);
  });
});
