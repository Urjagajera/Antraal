import { describe, expect, it } from 'vitest';
import { estimateMonthlyCost } from '@antraal/core';
import { SIMULATED_EXECUTION, createMockApi, demoDiscovery, type KeyValueStore } from './mock';

function store(): KeyValueStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

let n = 0;
const api = () => createMockApi({ store: store(), delayMs: 0, now: () => new Date('2026-12-18T06:00:00Z'), newId: () => `id${++n}` });

const request = () => ({
  name: 'Notes app',
  appScheme: 'http' as const,
  appPort: 80,
  appPath: '/',
  healthCheckPort: 80,
  healthCheckPath: '/health',
  resources: demoDiscovery().resources,
});

describe('mock API', () => {
  it('runs the full dry-run flow with the real core logic', async () => {
    const a = api();
    const { projectId } = await a.createProject(request());
    const { projects } = await a.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ name: 'Notes app', status: 'awake', wakeLinkPath: `/w/${projectId}` });

    const { plan } = await a.createPlan(projectId);
    expect(plan.state).toBe('draft');
    expect(plan.actions.map((x) => x.kind)).toContain('ec2-image-and-terminate');

    const { plan: approved, executionArn } = await a.approvePlan(projectId, plan.planId);
    expect(approved).toMatchObject({ state: 'executing', approvedBy: 'user:mock' });
    expect(executionArn).toBe(SIMULATED_EXECUTION); // simulated, never AWS
    await expect(a.approvePlan(projectId, plan.planId)).rejects.toMatchObject({ status: 409 });
    expect((await a.getProject(projectId)).project.status).toBe('sleeping-in-progress');
  });

  it('simulates sleep progress over time, then marks the project asleep', async () => {
    let t = new Date('2026-12-18T06:00:00Z');
    const a = createMockApi({ store: store(), delayMs: 0, now: () => t, newId: () => `id${++n}` });
    const { projectId } = await a.createProject(request());
    const { plan } = await a.createPlan(projectId);
    await a.approvePlan(projectId, plan.planId);

    t = new Date(t.getTime() + 3000);
    let p = await a.getProgress(projectId);
    expect(p.executionStatus).toBe('RUNNING');
    expect(p.resources.map((r) => r.resourceId).sort()).toEqual(['eipalloc-0c0ffee0000000001', 'i-0a1b2c3d4e5f60718', 'vol-0orphan00000000002']);
    expect(p.resources.find((r) => r.resourceId === 'i-0a1b2c3d4e5f60718')).toMatchObject({ step: 'create-restore-point', status: 'running' });

    t = new Date(t.getTime() + 60_000);
    p = await a.getProgress(projectId);
    expect(p.executionStatus).toBe('SUCCEEDED');
    expect(p.projectStatus).toBe('sleeping');
    expect(p.resources.every((r) => r.status === 'succeeded' && r.step === 'delete')).toBe(true);
    expect((await a.getProject(projectId)).latestPlan?.state).toBe('completed');

    const { entries, nextCursor } = await a.listAudit(projectId);
    expect(nextCursor).toBeNull();
    expect(entries.at(-1)?.action).toBe('CreateProject'); // oldest last
    expect(entries.map((e) => e.action)).toEqual(expect.arrayContaining(['CreatePlan', 'ApprovePlan', 'create-restore-point', 'delete']));
    expect(entries.filter((e) => e.actor === 'workflow:sleep').every((e) => e.details?.includes('Simulated'))).toBe(true);
  });

  it('validates input and reports missing items', async () => {
    const a = api();
    await expect(a.createProject({ ...request(), name: ' ' })).rejects.toMatchObject({ status: 400 });
    await expect(a.createProject({ ...request(), resources: [] })).rejects.toMatchObject({ status: 400 });
    await expect(a.getProject('nope')).rejects.toMatchObject({ status: 404 });
    await expect(a.discover({ sources: [] })).rejects.toMatchObject({ status: 400 });
  });

  it('does not invent prices: unknown costs stay null', async () => {
    const d = demoDiscovery();
    const ec2 = d.resources.find((r) => r.type === 'ec2-instance')!;
    expect(ec2.estMonthlyCost).toBeGreaterThan(0);
    const unlisted = { ...ec2.details, instanceType: 'm5.large' } as typeof ec2.details;
    expect(estimateMonthlyCost({ type: ec2.type, details: unlisted })).toBeNull();
    expect(d.resources.find((r) => r.type === 'dynamodb-table')!.estMonthlyCost).toBe(0);
  });
});
