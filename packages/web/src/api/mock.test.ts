import { describe, expect, it } from 'vitest';
import { createMockApi, demoDiscovery, type KeyValueStore } from './mock';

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
    expect(approved.state).toBe('approved');
    expect(executionArn).toBe(''); // nothing runs in mock mode
    await expect(a.approvePlan(projectId, plan.planId)).rejects.toMatchObject({ status: 409 });
    expect((await a.getProject(projectId)).latestPlan?.state).toBe('approved');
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
    expect(d.resources.find((r) => r.type === 'ec2-instance')!.estMonthlyCost).toBeNull();
    expect(d.resources.find((r) => r.type === 'dynamodb-table')!.estMonthlyCost).toBe(0);
  });
});
