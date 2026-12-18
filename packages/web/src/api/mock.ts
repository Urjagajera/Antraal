import {
  appUrlFor,
  approvePlan as approveDraft,
  buildPlan,
  estimateMonthlyCost,
  sumCosts,
  type AuditEntry,
  type DiscoveryResponse,
  type Plan,
  type Project,
  type ProjectSummary,
  type Resource,
} from '@antraal/core';
import { simulateSleepProgress, simulatedStepAudits } from './simulate';
import { ApiRequestError, type AntraalApi } from './types';

/**
 * Mock backend for building the UI without AWS. Uses the real core logic (plan builder,
 * approval rules, price table) on a fake "student project". Nothing here touches AWS.
 * After approval the sleep is only *simulated* over ~20 seconds; the UI labels it so.
 */

interface MockState {
  projects: Project[];
  resources: Resource[];
  plans: Plan[];
  /** Optional so demo data saved before the audit log existed still loads. */
  audit?: AuditEntry[];
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STORAGE_KEY = 'antraal.mock.v1';
const AUDIT_PAGE = 50;

/** Marks a demo-mode run; the UI shows it as simulated. */
export const SIMULATED_EXECUTION = 'demo:simulated-sleep';

/** What discovery returns in mock mode: the demo project from CLAUDE.md §12. */
export function demoDiscovery(): DiscoveryResponse {
  const base = { arn: null, region: 'ap-south-1', discoveredVia: 'stack' as const, estMonthlyCost: null };
  const resources: DiscoveryResponse['resources'] = [
    {
      ...base,
      type: 'ec2-instance',
      resourceId: 'i-0a1b2c3d4e5f60718',
      awsType: 'AWS::EC2::Instance',
      name: 'notes-app',
      category: 'supported',
      supported: true,
      tags: { Name: 'notes-app' },
      details: {
        kind: 'ec2-instance',
        instanceType: 't3.micro',
        state: 'running',
        availabilityZone: 'ap-south-1a',
        attachedVolumeIds: ['vol-0root000000000001'],
        rootDeviceType: 'ebs',
        publicIp: '13.233.10.24',
      },
    },
    {
      ...base,
      type: 'ebs-volume',
      resourceId: 'vol-0root000000000001',
      awsType: 'AWS::EC2::Volume',
      name: null,
      category: 'supported',
      supported: true,
      tags: {},
      details: { kind: 'ebs-volume', sizeGiB: 8, volumeType: 'gp3', availabilityZone: 'ap-south-1a', attachedInstanceId: 'i-0a1b2c3d4e5f60718', deleteOnTermination: true },
    },
    {
      ...base,
      type: 'ebs-volume',
      resourceId: 'vol-0orphan00000000002',
      awsType: 'AWS::EC2::Volume',
      name: 'old-data',
      category: 'supported',
      supported: true,
      tags: { Name: 'old-data' },
      details: { kind: 'ebs-volume', sizeGiB: 1, volumeType: 'gp3', availabilityZone: 'ap-south-1a', attachedInstanceId: null, deleteOnTermination: null },
    },
    {
      ...base,
      type: 'elastic-ip',
      resourceId: 'eipalloc-0c0ffee0000000001',
      awsType: 'AWS::EC2::EIP',
      name: null,
      category: 'supported',
      supported: true,
      tags: {},
      details: { kind: 'elastic-ip', allocationId: 'eipalloc-0c0ffee0000000001', publicIp: '13.233.10.24', associatedInstanceId: 'i-0a1b2c3d4e5f60718' },
    },
    { ...base, type: 'dynamodb-table', resourceId: 'notes', awsType: 'AWS::DynamoDB::Table', name: null, category: 'near-zero', supported: false, tags: {}, details: { kind: 'generic' } },
    { ...base, type: 'lambda-function', resourceId: 'notes-api', awsType: 'AWS::Lambda::Function', name: null, category: 'near-zero', supported: false, tags: {}, details: { kind: 'generic' } },
  ];
  return {
    resources: resources.map((r) => ({ ...r, estMonthlyCost: estimateMonthlyCost(r) })),
    skippedSystemResourceCount: 0,
    warnings: ['2 configuration resource(s) (IAM, security groups, VPC wiring, API stages) were skipped: they cost nothing on their own.'],
  };
}

function memoryStore(): KeyValueStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

export function createMockApi(options: { store?: KeyValueStore; delayMs?: number; now?: () => Date; newId?: () => string } = {}): AntraalApi {
  const store = options.store ?? (typeof localStorage !== 'undefined' ? localStorage : memoryStore());
  const delayMs = options.delayMs ?? 350;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID().slice(0, 8));

  const load = (): MockState => {
    const raw = store.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as MockState) : { projects: [], resources: [], plans: [] };
  };
  const save = (s: MockState) => store.setItem(STORAGE_KEY, JSON.stringify(s));
  const wait = <T>(value: T): Promise<T> => new Promise((r) => setTimeout(() => r(value), delayMs));
  const notFound = (what: string) => new ApiRequestError(`${what} not found`, 404, 'not-found');

  const audit = (s: MockState, projectId: string, action: string, after: unknown, details: string | null = null) => {
    (s.audit ??= []).push({
      projectId,
      timestamp: now().toISOString(),
      auditId: newId(),
      actor: 'user:mock',
      action,
      resourceId: null,
      result: 'success',
      before: null,
      after,
      details,
    });
  };

  const latestPlan = (s: MockState, projectId: string) =>
    s.plans.filter((p) => p.projectId === projectId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;

  return {
    mode: 'mock',

    async listProjects() {
      const s = load();
      const projects: ProjectSummary[] = s.projects.map((p) => {
        const res = s.resources.filter((r) => r.projectId === p.projectId && r.category !== 'unsupported');
        return {
          projectId: p.projectId,
          name: p.name,
          status: p.status,
          estMonthlyCostAwake: sumCosts(res.map((r) => r.estMonthlyCost)),
          estMonthlyCostAsleep: latestPlan(s, p.projectId)?.costAfter ?? null,
          wakeLinkPath: `/w/${p.projectId}`,
          currentAppUrl: p.currentAppUrl,
        };
      });
      return wait({ projects });
    },

    async getProject(projectId) {
      const s = load();
      const project = s.projects.find((p) => p.projectId === projectId);
      if (!project) throw notFound('Project');
      return wait({
        project,
        resources: s.resources.filter((r) => r.projectId === projectId),
        latestPlan: latestPlan(s, projectId),
      });
    },

    async discover(request) {
      if (request.sources.length === 0) throw new ApiRequestError('Add at least one source.', 400, 'bad-request');
      return wait(demoDiscovery());
    },

    async createProject(request) {
      if (!request.name.trim()) throw new ApiRequestError('Project name is required.', 400, 'bad-request');
      if (request.resources.length === 0) throw new ApiRequestError('Keep at least one resource.', 400, 'bad-request');
      const s = load();
      const projectId = newId();
      const ts = now().toISOString();
      const instances = request.resources.filter((r) => r.details.kind === 'ec2-instance');
      const publicIp = instances.length === 1 && instances[0]!.details.kind === 'ec2-instance' ? instances[0]!.details.publicIp : null;
      s.projects.push({
        projectId,
        name: request.name.trim(),
        status: 'awake',
        appScheme: request.appScheme,
        appPort: request.appPort,
        appPath: request.appPath,
        healthCheckPort: request.healthCheckPort,
        healthCheckPath: request.healthCheckPath,
        currentAppUrl: publicIp ? appUrlFor(request, publicIp) : null,
        activePlanId: null,
        autoSleepHours: null,
        lastVisitAt: null,
        errorMessage: null,
        createdAt: ts,
        updatedAt: ts,
      });
      s.resources.push(...request.resources.map((r) => ({ ...r, projectId })));
      audit(s, projectId, 'CreateProject', { name: request.name.trim(), resourceCount: request.resources.length });
      save(s);
      return wait({ projectId });
    },

    async createPlan(projectId) {
      const s = load();
      if (!s.projects.some((p) => p.projectId === projectId)) throw notFound('Project');
      const plan = buildPlan({
        projectId,
        planId: newId(),
        resources: s.resources.filter((r) => r.projectId === projectId),
        now: now().toISOString(),
      });
      s.plans.push(plan);
      audit(s, projectId, 'CreatePlan', { planId: plan.planId, actions: plan.actions.length, dryRun: true }, 'Dry run: nothing was changed.');
      save(s);
      return wait({ plan });
    },

    async getPlan(projectId, planId) {
      const plan = load().plans.find((p) => p.projectId === projectId && p.planId === planId);
      if (!plan) throw notFound('Plan');
      return wait(plan);
    },

    async approvePlan(projectId, planId) {
      const s = load();
      const i = s.plans.findIndex((p) => p.projectId === projectId && p.planId === planId);
      if (i < 0) throw notFound('Plan');
      if (s.plans[i]!.state === 'draft' && latestPlan(s, projectId)!.createdAt > s.plans[i]!.createdAt) {
        throw new ApiRequestError('There is a newer plan for this project. Open the latest plan, or make a new one.', 409, 'conflict');
      }
      let approved: Plan;
      try {
        approved = approveDraft(s.plans[i]!, 'user:mock', now().toISOString());
      } catch (e) {
        throw new ApiRequestError((e as Error).message, 409, 'conflict');
      }
      const executing: Plan = { ...approved, state: 'executing', executionArn: SIMULATED_EXECUTION };
      s.plans[i] = executing;
      const project = s.projects.find((p) => p.projectId === projectId);
      if (project) {
        project.status = 'sleeping-in-progress';
        project.activePlanId = planId;
        project.updatedAt = now().toISOString();
      }
      audit(s, projectId, 'ApprovePlan', { state: 'executing', executionArn: SIMULATED_EXECUTION }, 'Demo mode: the sleep is simulated.');
      save(s);
      return wait({ plan: executing, executionArn: SIMULATED_EXECUTION });
    },

    async getProgress(projectId) {
      const s = load();
      const project = s.projects.find((p) => p.projectId === projectId);
      if (!project) throw notFound('Project');
      const plan = s.plans.find((p) => p.planId === project.activePlanId);
      if (!plan || plan.state === 'draft') {
        return wait({ projectStatus: project.status, executionArn: null, executionStatus: null, resources: [] });
      }
      const sim = simulateSleepProgress(plan, now());
      if (sim.done && plan.state === 'executing') {
        plan.state = 'completed';
        project.status = 'sleeping';
        project.currentAppUrl = null;
        project.updatedAt = now().toISOString();
        save(s);
      }
      return wait({
        projectStatus: project.status,
        executionArn: plan.executionArn,
        executionStatus: sim.done ? 'SUCCEEDED' : 'RUNNING',
        resources: sim.resources,
      });
    },

    async listAudit(projectId, cursor) {
      const s = load();
      if (!s.projects.some((p) => p.projectId === projectId)) throw notFound('Project');
      const simulated = s.plans
        .filter((p) => p.projectId === projectId && p.executionArn === SIMULATED_EXECUTION)
        .flatMap((p) => simulatedStepAudits(p, now()));
      // Oldest first by time (stable sort keeps write order for equal times), then newest first.
      const all = [...(s.audit ?? []).filter((a) => a.projectId === projectId), ...simulated]
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        .reverse();
      const start = cursor ? Number(cursor) || 0 : 0;
      const entries = all.slice(start, start + AUDIT_PAGE);
      return wait({ entries, nextCursor: start + AUDIT_PAGE < all.length ? String(start + AUDIT_PAGE) : null });
    },
  };
}
