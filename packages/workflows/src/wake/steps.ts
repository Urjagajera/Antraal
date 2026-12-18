import { createHash } from 'node:crypto';
import {
  DescribeInstancesCommand,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type EC2Client,
  type Instance,
  type TagSpecification,
} from '@aws-sdk/client-ec2';
import {
  MANAGED_TAG_KEY,
  MANAGED_TAG_VALUE,
  PROJECT_TAG_KEY,
  WAKE_LOCK_DURATION_SECONDS,
  WAKE_WORKFLOW_ACTOR,
  appUrlFor,
  assertNotSystemResource,
  buildRunInstancesInput,
  nowEpochSeconds,
  type AuditResult,
  type Ec2Manifest,
  type Project,
} from '@antraal/core';
import { MAX_STEP_RETRIES, WorkflowError, describeError, isNotFound, isTransient } from '../sleep/errors';
import type { ManifestFiles } from '../sleep/store';
import type { Probe } from './probe';
import type { FinishWakeOutcome, WakeStore } from './store';

/**
 * WakeProject steps (CLAUDE.md §6, wake-link contract in packages/functions/src/wake-link/handler.ts).
 * Input `{ projectId, lockAcquiredAt }`; the wake link has already taken the lock and set the
 * project to 'waking'. Every step is safe to retry.
 */

/** Tag on every relaunched instance: which slept instance it replaces. Finds it again on retry. */
export const WOKEN_FROM_TAG_KEY = 'antraal:woken-from';

/** Stop this long before the 20-minute lock expires, so the result is written while we own it. */
export const DEADLINE_MARGIN_SECONDS = 120;

export interface WakeDeps {
  ec2: Pick<EC2Client, 'send'>;
  store: WakeStore;
  files: ManifestFiles;
  probe: Probe;
  now: () => Date;
  newId: () => string;
}

export interface WakeRef {
  projectId: string;
  lockAcquiredAt: string;
}

export interface WakeItem extends WakeRef {
  resourceId: string;
  deadline: string;
}

/** Task input: the item plus `$$.State.RetryCount` from the Step Functions context. */
export interface StepInput extends WakeItem {
  retryCount?: number;
}

export interface CheckInput extends StepInput {
  instanceId: string;
}

/** What each instance reports. Every field is always present (Step Functions paths need them). */
export interface InstanceResult {
  resourceId: string;
  instanceId: string | null;
  host: string | null;
  ok: boolean;
  ready: boolean;
  error: string | null;
}

export interface LoadResult extends WakeRef {
  ok: boolean;
  error: string | null;
  planId: string | null;
  deadline: string | null;
  instances: WakeItem[];
}

export interface HealthInput extends WakeRef {
  deadline: string;
  instances: InstanceResult[];
}

export interface HealthResult {
  ok: boolean;
  ready: boolean;
  appUrl: string | null;
  instanceId: string | null;
  error: string | null;
}

export interface FinishInput extends WakeRef {
  instances: InstanceResult[];
  health: HealthResult;
}

export interface FinishResult {
  status: 'awake' | 'error';
  currentAppUrl: string | null;
  outcome: FinishWakeOutcome;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

type Log = (action: string, result: AuditResult, details: string | null, extra?: { before?: unknown; after?: unknown }) => Promise<void>;

/** Audit writer for one task; timestamps strictly increase within it. */
function auditor(deps: WakeDeps, projectId: string, resourceId: string | null): Log {
  let last = 0;
  return async (action, result, details, extra = {}) => {
    const ms = Math.max(deps.now().getTime(), last + 1);
    last = ms;
    await deps.store.writeAudit({
      projectId,
      timestamp: new Date(ms).toISOString(),
      auditId: deps.newId(),
      actor: WAKE_WORKFLOW_ACTOR,
      action,
      resourceId,
      result,
      before: extra.before ?? null,
      after: extra.after ?? null,
      details,
    });
  };
}

/** Transient errors are re-thrown for Step Functions to retry; anything else ends this instance. */
async function guarded(input: StepInput, log: Log, action: string, onFailure: (error: string) => InstanceResult, body: () => Promise<InstanceResult>) {
  try {
    return await body();
  } catch (e) {
    if (isTransient(e) && (input.retryCount ?? 0) < MAX_STEP_RETRIES) throw e;
    const message = describeError(e);
    await log(action, 'failure', message);
    return onFailure(message);
  }
}

const failedInstance = (resourceId: string, instanceId: string | null) => (error: string): InstanceResult => ({
  resourceId,
  instanceId,
  host: null,
  ok: false,
  ready: false,
  error,
});

/** We may still start things: the lock is ours and has not expired. */
async function holdsLock(deps: WakeDeps, ref: WakeRef): Promise<boolean> {
  const lock = await deps.store.getWakeLock(ref.projectId);
  return !!lock && lock.acquiredAt === ref.lockAcquiredAt && lock.expiresAt > nowEpochSeconds(deps.now());
}

/**
 * No newer wake has started: the lock item is still ours, even if it has expired (a new wake
 * replaces it with its own acquiredAt). Enough to clean up after ourselves.
 */
async function lockIsOurs(deps: WakeDeps, ref: WakeRef): Promise<boolean> {
  return (await deps.store.getWakeLock(ref.projectId))?.acquiredAt === ref.lockAcquiredAt;
}

function pastDeadline(deps: WakeDeps, deadline: string | null): boolean {
  return !!deadline && deps.now().getTime() > Date.parse(deadline);
}

function minutesUntil(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
}

/** Instances an earlier attempt of this wake (or a crashed one) launched for these resources. */
async function findRelaunched(deps: WakeDeps, projectId: string, resourceIds: string[], states: string[]): Promise<Instance[]> {
  const found: Instance[] = [];
  let token: string | undefined;
  do {
    const res = await deps.ec2.send(
      new DescribeInstancesCommand({
        Filters: [
          { Name: `tag:${PROJECT_TAG_KEY}`, Values: [projectId] },
          { Name: `tag:${WOKEN_FROM_TAG_KEY}`, Values: resourceIds },
          { Name: 'instance-state-name', Values: states },
        ],
        NextToken: token,
      }),
    );
    found.push(...(res.Reservations ?? []).flatMap((r) => r.Instances ?? []));
    token = res.NextToken;
  } while (token);
  return found;
}

const tagValue = (instance: Instance, key: string) => instance.Tags?.find((t) => t.Key === key)?.Value;

/** Same client token for every retry of one wake, so RunInstances never starts a second copy. */
export function clientToken(item: WakeItem): string {
  return createHash('sha256').update(`${item.projectId}|${item.resourceId}|${item.lockAcquiredAt}`).digest('hex').slice(0, 64);
}

function withWokenFrom(specs: TagSpecification[] | undefined, resourceId: string): TagSpecification[] {
  return (specs ?? []).map((spec) =>
    spec.ResourceType === 'instance'
      ? { ...spec, Tags: [...(spec.Tags ?? []).filter((t) => t.Key !== WOKEN_FROM_TAG_KEY), { Key: WOKEN_FROM_TAG_KEY, Value: resourceId }] }
      : spec,
  );
}

/** Where to ask "is the app up": the new host with the project's health check port and path. */
export function healthUrl(project: Pick<Project, 'appScheme' | 'appPort' | 'healthCheckPort' | 'healthCheckPath'>, host: string): string {
  const scheme = project.healthCheckPort === project.appPort ? project.appScheme : project.healthCheckPort === 443 ? 'https' : 'http';
  return appUrlFor({ appScheme: scheme, appPort: project.healthCheckPort, appPath: project.healthCheckPath }, host);
}

// ---------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------

/** Checks we still own this wake and that every instance has a ready restore point. Starts nothing. */
export async function load(input: WakeRef, deps: WakeDeps): Promise<LoadResult> {
  const log = auditor(deps, input.projectId, null);
  const stop = async (error: string): Promise<LoadResult> => {
    await log('PrepareWake', 'failure', error);
    return { ...input, ok: false, error, planId: null, deadline: null, instances: [] };
  };

  const project = await deps.store.getProject(input.projectId);
  if (!project) return stop('The project no longer exists.');
  if (project.status !== 'waking') return stop(`The project is ${project.status}, not waking. Nothing was started.`);
  if (!(await holdsLock(deps, input))) return stop('Another wake took over this project. Nothing was started.');
  if (!project.activePlanId) return stop('This project has never been put to sleep, so there is nothing to wake.');

  const plan = await deps.store.getPlan(input.projectId, project.activePlanId);
  if (!plan || (plan.state !== 'completed' && plan.state !== 'partially-failed')) {
    return stop(`The last sleep plan is ${plan?.state ?? 'missing'}, so there is nothing to wake from.`);
  }
  const instanceIds = plan.actions.filter((a) => a.kind === 'ec2-image-and-terminate').map((a) => a.resourceId);
  if (instanceIds.length === 0) return stop('The last sleep had no EC2 instance, so there is nothing to start.');

  const missing: string[] = [];
  for (const id of instanceIds) {
    const record = await deps.store.getManifest(input.projectId, id);
    if (record?.kind !== 'ec2-instance' || record.restorePointState !== 'available') missing.push(id);
  }
  if (missing.length) return stop(`No ready restore point for ${missing.join(', ')}. Nothing was started.`);

  const deadline = new Date(Date.parse(input.lockAcquiredAt) + (WAKE_LOCK_DURATION_SECONDS - DEADLINE_MARGIN_SECONDS) * 1000).toISOString();
  await log('PrepareWake', 'success', `Waking ${instanceIds.length} EC2 instance(s) from plan ${plan.planId}.`);
  return {
    ...input,
    ok: true,
    error: null,
    planId: plan.planId,
    deadline,
    instances: instanceIds.map((resourceId) => ({ projectId: input.projectId, lockAcquiredAt: input.lockAcquiredAt, resourceId, deadline })),
  };
}

/** Relaunch one slept instance from its AMI and manifest, or pick up the copy an earlier attempt started. */
export async function launch(input: StepInput, deps: WakeDeps): Promise<InstanceResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'RunInstances', failedInstance(input.resourceId, null), async () => {
    if (pastDeadline(deps, input.deadline)) throw new WorkflowError('Out of time before the instance could be started.');
    if (!(await holdsLock(deps, input))) throw new WorkflowError('Another wake took over this project; not starting a second copy.');

    // Urja's wake-link note: a visitor can press "Try again", so reuse what is already starting.
    const [existing] = await findRelaunched(deps, input.projectId, [input.resourceId], ['pending', 'running']);
    if (existing?.InstanceId) {
      await log('ReuseInstance', 'success', `${existing.InstanceId} was already started by an earlier attempt; using it.`, {
        after: { instanceId: existing.InstanceId },
      });
      return { resourceId: input.resourceId, instanceId: existing.InstanceId, host: null, ok: true, ready: false, error: null };
    }

    const record = await deps.store.getManifest(input.projectId, input.resourceId);
    if (record?.restorePointState !== 'available') throw new WorkflowError(`The restore point of ${input.resourceId} is not ready.`);
    const manifest = await deps.files.get(record.s3Key);
    if (manifest.kind !== 'ec2-instance') throw new WorkflowError(`The manifest of ${input.resourceId} is not an EC2 manifest.`);
    const run = buildRunInstancesInput(manifest as Ec2Manifest);

    const res = await deps.ec2.send(
      new RunInstancesCommand({ ...run, TagSpecifications: withWokenFrom(run.TagSpecifications, input.resourceId), ClientToken: clientToken(input) }),
    );
    const instanceId = res.Instances?.[0]?.InstanceId;
    if (!instanceId) throw new WorkflowError('RunInstances answered without an instance.');
    await log('RunInstances', 'success', `Started ${instanceId} from AMI ${manifest.amiId} with the saved configuration.`, {
      before: { instanceId: input.resourceId },
      after: { instanceId, amiId: manifest.amiId },
    });
    return { resourceId: input.resourceId, instanceId, host: null, ok: true, ready: false, error: null };
  });
}

/** Wait until the new instance is running and has a public address. */
export async function instanceCheck(input: CheckInput, deps: WakeDeps): Promise<InstanceResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  const notReady: InstanceResult = { resourceId: input.resourceId, instanceId: input.instanceId, host: null, ok: true, ready: false, error: null };
  return guarded(input, log, 'InstanceRunning', failedInstance(input.resourceId, input.instanceId), async () => {
    let instance: Instance | undefined;
    try {
      instance = (await deps.ec2.send(new DescribeInstancesCommand({ InstanceIds: [input.instanceId] }))).Reservations?.[0]?.Instances?.[0];
    } catch (e) {
      // Right after RunInstances the new ID may not be visible yet.
      if (!isNotFound(e)) throw e;
    }
    const state = instance?.State?.Name;
    if (state === 'running') {
      const host = instance?.PublicDnsName || instance?.PublicIpAddress || null;
      await log('InstanceRunning', 'success', host ? `${input.instanceId} is running at ${host}.` : `${input.instanceId} is running but has no public address.`, {
        after: { instanceId: input.instanceId, host },
      });
      return { ...notReady, host, ready: true };
    }
    if (state && state !== 'pending') throw new WorkflowError(`${input.instanceId} is ${state} instead of starting.`);
    if (pastDeadline(deps, input.deadline)) throw new WorkflowError(`${input.instanceId} did not start in time.`);
    return notReady;
  });
}

/** One round of HTTP checks against the new instances. The state machine waits and asks again. */
export async function healthCheck(input: HealthInput, deps: WakeDeps): Promise<HealthResult> {
  const log = auditor(deps, input.projectId, null);
  const fail = async (error: string, details = error): Promise<HealthResult> => {
    await log('HealthCheck', 'failure', details);
    return { ok: false, ready: false, appUrl: null, instanceId: null, error };
  };

  const failed = input.instances.filter((i) => !i.ok);
  if (failed.length) return fail(`Could not start ${failed.map((i) => `${i.resourceId} (${i.error})`).join('; ')}.`);
  const project = await deps.store.getProject(input.projectId);
  if (!project) return fail('The project no longer exists.');
  const targets = input.instances.filter((i): i is InstanceResult & { host: string } => !!i.host);
  if (targets.length === 0) return fail('The new instance has no public address, so the app cannot be reached.');

  // With several instances, the app is the first one that answers on the health check port.
  const tried: string[] = [];
  for (const t of targets) {
    const url = healthUrl(project, t.host);
    const r = await deps.probe(url);
    if (r.healthy) {
      const appUrl = appUrlFor(project, t.host);
      await log('HealthCheck', 'success', `${url} answered (${r.detail}). The app is at ${appUrl}.`, { after: { appUrl, instanceId: t.instanceId } });
      return { ok: true, ready: true, appUrl, instanceId: t.instanceId, error: null };
    }
    tried.push(`${url}: ${r.detail}`);
  }

  if (pastDeadline(deps, input.deadline)) {
    const minutes = minutesUntil(input.lockAcquiredAt, input.deadline);
    return fail(
      `The server started, but the app did not answer on port ${project.healthCheckPort} within ${minutes} minutes.`,
      `No answer in time (${tried.join('; ')}). The app must start by itself on boot (systemd, pm2 startup or a Docker restart policy).`,
    );
  }
  return { ok: true, ready: false, appUrl: null, instanceId: null, error: tried.join('; ') };
}

/** Stop the copies this wake started that never answered, so a failed wake costs nothing. */
async function terminateRelaunched(deps: WakeDeps, ref: WakeRef, resourceIds: string[]): Promise<void> {
  const instances = await findRelaunched(deps, ref.projectId, resourceIds, ['pending', 'running', 'stopping', 'stopped']);
  for (const instance of instances) {
    const id = instance.InstanceId!;
    const log = auditor(deps, ref.projectId, tagValue(instance, WOKEN_FROM_TAG_KEY) ?? id);
    // Only copies Antraal launched itself (IAM enforces the managed tag as well).
    assertNotSystemResource(id, instance.Tags);
    if (tagValue(instance, MANAGED_TAG_KEY) !== MANAGED_TAG_VALUE || tagValue(instance, PROJECT_TAG_KEY) !== ref.projectId) continue;
    await deps.ec2.send(new TerminateInstancesCommand({ InstanceIds: [id] }));
    await log('TerminateInstances', 'success', `Stopped ${id}, which did not answer, so it does not keep costing money. The AMI still has everything.`, {
      before: { instanceId: id },
    });
  }
}

/** Status 'awake' + app URL, or 'error' + a plain sentence; then the lock is released (same write). */
export async function finish(input: FinishInput, deps: WakeDeps): Promise<FinishResult> {
  const log = auditor(deps, input.projectId, null);
  const awake = input.health.ok && input.health.ready && !!input.health.appUrl;
  const errorMessage = awake ? null : (input.health.error ?? 'Waking up did not finish.');

  if (!awake && input.instances.length > 0 && (await lockIsOurs(deps, input))) {
    try {
      await terminateRelaunched(deps, input, input.instances.map((i) => i.resourceId));
    } catch (e) {
      await log('TerminateInstances', 'failure', `Could not stop the copy that did not answer: ${describeError(e)}. Check the EC2 console.`);
    }
  }

  const outcome = await deps.store.finishWake({
    projectId: input.projectId,
    lockAcquiredAt: input.lockAcquiredAt,
    status: awake ? 'awake' : 'error',
    currentAppUrl: awake ? input.health.appUrl : null,
    errorMessage,
    now: deps.now().toISOString(),
  });
  const what = awake ? `Awake at ${input.health.appUrl}.` : `Wake failed: ${errorMessage}`;
  const note =
    outcome === 'lock-lost'
      ? ' Not recorded: another wake took over this project.'
      : outcome === 'status-changed'
        ? ' Not recorded: the project was no longer waking.'
        : '';
  await log('FinishWake', awake && outcome === 'ok' ? 'success' : 'failure', `${what}${note}`, {
    after: { status: awake ? 'awake' : 'error', outcome },
  });
  return { status: awake ? 'awake' : 'error', currentAppUrl: awake ? input.health.appUrl : null, outcome };
}

export interface RecordFailureInput extends WakeItem {
  action: 'RunInstances' | 'InstanceRunning';
  instanceId?: string | null;
  error?: { Error?: string; Cause?: string };
}

/** Catch target when a step for one instance keeps crashing (Lambda error after retries, timeout). */
export async function recordFailure(input: RecordFailureInput, deps: WakeDeps): Promise<InstanceResult> {
  let reason = input.error?.Error ?? 'unknown error';
  try {
    const cause = JSON.parse(input.error?.Cause ?? '{}') as { errorMessage?: string };
    if (cause.errorMessage) reason = `${reason}: ${cause.errorMessage}`;
  } catch {
    if (input.error?.Cause) reason = `${reason}: ${input.error.Cause}`;
  }
  const message = `Starting ${input.resourceId} stopped unexpectedly (${reason}).`;
  await auditor(deps, input.projectId, input.resourceId)(input.action, 'failure', message);
  return failedInstance(input.resourceId, input.instanceId ?? null)(message);
}

/** Catch target for the whole workflow: never leave the project 'waking' with the lock held. */
export async function failSafe(input: WakeRef & { error?: { Error?: string; Cause?: string } }, deps: WakeDeps): Promise<{ outcome: FinishWakeOutcome }> {
  const errorMessage = 'Waking up stopped unexpectedly. Please try again in a few minutes.';
  const outcome = await deps.store.finishWake({
    projectId: input.projectId,
    lockAcquiredAt: input.lockAcquiredAt,
    status: 'error',
    currentAppUrl: null,
    errorMessage,
    now: deps.now().toISOString(),
  });
  await auditor(deps, input.projectId, null)(
    'FinishWake',
    'failure',
    `${errorMessage} (${input.error?.Error ?? 'unknown error'}). An instance may already be running; the next attempt reuses it.`,
    { after: { status: 'error', outcome } },
  );
  return { outcome };
}
