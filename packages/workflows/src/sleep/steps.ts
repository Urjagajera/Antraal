import {
  CreateImageCommand,
  CreateSnapshotCommand,
  DeleteVolumeCommand,
  DescribeAddressesCommand,
  DescribeImagesCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeSnapshotsCommand,
  DescribeVolumesCommand,
  DisassociateAddressCommand,
  ModifyInstanceAttributeCommand,
  ReleaseAddressCommand,
  TerminateInstancesCommand,
  type Address,
  type EC2Client,
  type Instance,
  type Tag,
  type Volume,
} from '@aws-sdk/client-ec2';
import {
  DESTRUCTIVE_ACTION_KINDS,
  PROJECT_TAG_KEY,
  SLEEP_WORKFLOW_ACTOR,
  assertDestructiveActionAllowed,
  assertInApprovedPlan,
  assertNotSystemResource,
  buildEbsManifest,
  buildEc2Manifest,
  buildEipManifest,
  toManifestRecord,
  volumesToDeleteWithInstance,
  type AuditResult,
  type Ec2Manifest,
  type Plan,
  type PlanActionKind,
  type SleepStep,
} from '@antraal/core';
import { MAX_STEP_RETRIES, WorkflowError, describeError, isNotFound, isTransient } from './errors';
import type { FinalPlanState, FinalProjectStatus, ManifestFiles, SleepStore } from './store';

/**
 * The SleepProject steps (CLAUDE.md §3.3, §5). Each function is one Step Functions task.
 *
 * Expected problems (resource gone, safety check failed, restore point failed) are written to
 * the audit log and returned as { ok: false }, so the workflow carries on with the other
 * resources. Transient AWS errors are re-thrown while Step Functions still has retries left.
 */

/** Give up waiting for an AMI / snapshot after this long; the resource is left untouched. */
export const IMAGE_TIMEOUT_MINUTES = 45;
export const SNAPSHOT_TIMEOUT_MINUTES = 60;

export const PLAN_TAG_KEY = 'antraal:plan';
export const SOURCE_TAG_KEY = 'antraal:restore-point-for';

const GONE_INSTANCE_STATES = ['shutting-down', 'terminated'];

export interface SleepDeps {
  ec2: Pick<EC2Client, 'send'>;
  store: SleepStore;
  files: ManifestFiles;
  now: () => Date;
  newId: () => string;
}

export interface PlanRef {
  projectId: string;
  planId: string;
}

export interface SleepItem extends PlanRef {
  resourceId: string;
}

/** Task input: the item plus `$$.State.RetryCount` from the Step Functions context. */
export interface StepInput extends SleepItem {
  retryCount?: number;
}

export interface StepResult {
  resourceId: string;
  ok: boolean;
  error: string | null;
}

export interface RestorePointResult extends StepResult {
  restorePointId: string | null;
  startedAt: string | null;
  ready: boolean;
}

export interface ItemResult {
  resourceId: string;
  kind: 'ec2-instance' | 'ebs-volume' | 'elastic-ip';
  ok: boolean;
  error: string | null;
}

export interface LoadPlanResult extends PlanRef {
  instances: SleepItem[];
  volumes: SleepItem[];
  addresses: SleepItem[];
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

type Log = (
  action: string,
  result: AuditResult,
  details: string | null,
  extra?: { resourceId?: string | null; before?: unknown; after?: unknown },
) => Promise<void>;

/**
 * Audit writer for one task. Timestamps strictly increase within the task, so two entries
 * written in the same millisecond still sort in the order they happened (the progress page
 * reads the last one).
 */
function auditor(deps: SleepDeps, projectId: string, resourceId: string | null): Log {
  let last = 0;
  return async (action, result, details, extra = {}) => {
    const ms = Math.max(deps.now().getTime(), last + 1);
    last = ms;
    await deps.store.writeAudit({
      projectId,
      timestamp: new Date(ms).toISOString(),
      auditId: deps.newId(),
      actor: SLEEP_WORKFLOW_ACTOR,
      action,
      resourceId: extra.resourceId === undefined ? resourceId : extra.resourceId,
      result,
      before: extra.before ?? null,
      after: extra.after ?? null,
      details,
    });
  };
}

/**
 * Runs a step body. `setStep` tracks which progress step is running, so a failure is shown on
 * the right step. Transient errors are re-thrown while Step Functions can still retry.
 */
async function guarded<T extends StepResult>(
  input: StepInput,
  log: Log,
  firstStep: SleepStep,
  onFailure: (error: string) => T,
  body: (setStep: (step: SleepStep) => void) => Promise<T>,
): Promise<T> {
  let current = firstStep;
  try {
    return await body((step) => {
      current = step;
    });
  } catch (e) {
    if (isTransient(e) && (input.retryCount ?? 0) < MAX_STEP_RETRIES) throw e;
    const message = describeError(e);
    await log(current, 'failure', message);
    return onFailure(message);
  }
}

async function requirePlan(deps: SleepDeps, ref: PlanRef): Promise<Plan> {
  const plan = await deps.store.getPlan(ref.projectId, ref.planId);
  if (!plan) throw new WorkflowError(`Plan ${ref.planId} was not found.`);
  return plan;
}

async function describeInstance(deps: SleepDeps, instanceId: string): Promise<Instance | null> {
  try {
    const res = await deps.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
    return res.Reservations?.[0]?.Instances?.[0] ?? null;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

async function describeVolume(deps: SleepDeps, volumeId: string): Promise<Volume | null> {
  try {
    const res = await deps.ec2.send(new DescribeVolumesCommand({ VolumeIds: [volumeId] }));
    return res.Volumes?.[0] ?? null;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

async function describeAddress(deps: SleepDeps, allocationId: string): Promise<Address | null> {
  try {
    const res = await deps.ec2.send(new DescribeAddressesCommand({ AllocationIds: [allocationId] }));
    return res.Addresses?.[0] ?? null;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

/** Tags on AMIs and snapshots Antraal creates, so they can be found again and cleaned up. */
function restorePointTags(item: SleepItem): Tag[] {
  return [
    { Key: 'Name', Value: `antraal restore point for ${item.resourceId}` },
    { Key: PROJECT_TAG_KEY, Value: item.projectId },
    { Key: PLAN_TAG_KEY, Value: item.planId },
    { Key: SOURCE_TAG_KEY, Value: item.resourceId },
  ];
}

/** Deterministic AMI name: a retried step finds the AMI it already started instead of making another. */
export function restorePointImageName(item: SleepItem): string {
  return `antraal-${item.projectId}-${item.planId}-${item.resourceId}`;
}

const FAILED_IMAGE_STATES = ['failed', 'invalid', 'error', 'deregistered'];

async function findOrCreateImage(deps: SleepDeps, item: SleepItem): Promise<string> {
  const name = restorePointImageName(item);
  const existing = (
    await deps.ec2.send(new DescribeImagesCommand({ Owners: ['self'], Filters: [{ Name: 'name', Values: [name] }] }))
  ).Images?.[0];
  if (existing?.ImageId) {
    if (existing.State && FAILED_IMAGE_STATES.includes(existing.State)) {
      throw new WorkflowError(`An earlier restore point ${existing.ImageId} for this plan ended as "${existing.State}". Make a new plan to try again.`);
    }
    return existing.ImageId;
  }
  const res = await deps.ec2.send(
    new CreateImageCommand({
      InstanceId: item.resourceId,
      Name: name,
      Description: `Antraal restore point for ${item.resourceId} (project ${item.projectId}, plan ${item.planId})`,
      // Decision D7: reboot for a consistent filesystem; the instance is terminated anyway.
      NoReboot: false,
      TagSpecifications: [
        { ResourceType: 'image', Tags: restorePointTags(item) },
        { ResourceType: 'snapshot', Tags: restorePointTags(item) },
      ],
    }),
  );
  if (!res.ImageId) throw new WorkflowError('CreateImage returned no image ID.');
  return res.ImageId;
}

async function findOrCreateSnapshot(deps: SleepDeps, item: SleepItem): Promise<string> {
  const existing = (
    await deps.ec2.send(
      new DescribeSnapshotsCommand({
        OwnerIds: ['self'],
        Filters: [
          { Name: 'volume-id', Values: [item.resourceId] },
          { Name: `tag:${PLAN_TAG_KEY}`, Values: [item.planId] },
        ],
      }),
    )
  ).Snapshots?.find((s) => s.State !== 'error');
  if (existing?.SnapshotId) return existing.SnapshotId;
  const res = await deps.ec2.send(
    new CreateSnapshotCommand({
      VolumeId: item.resourceId,
      Description: `Antraal restore point for ${item.resourceId} (project ${item.projectId}, plan ${item.planId})`,
      TagSpecifications: [{ ResourceType: 'snapshot', Tags: restorePointTags(item) }],
    }),
  );
  if (!res.SnapshotId) throw new WorkflowError('CreateSnapshot returned no snapshot ID.');
  return res.SnapshotId;
}

function minutesSince(iso: string | null | undefined, now: Date): number {
  const start = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(start) ? 0 : (now.getTime() - start) / 60_000;
}

const notReady = (input: SleepItem, restorePointId: string | null, startedAt: string | null): RestorePointResult => ({
  resourceId: input.resourceId,
  ok: true,
  error: null,
  restorePointId,
  startedAt,
  ready: false,
});

const failedRestorePoint = (resourceId: string) => (error: string): RestorePointResult => ({
  resourceId,
  ok: false,
  error,
  restorePointId: null,
  startedAt: null,
  ready: false,
});

const failedStep = (resourceId: string) => (error: string): StepResult => ({ resourceId, ok: false, error });

// ---------------------------------------------------------------------------------------------
// LoadPlan
// ---------------------------------------------------------------------------------------------

/** Reads the approved plan and splits the work. Throws if the plan is not approved. */
export async function loadPlan(input: PlanRef, deps: SleepDeps): Promise<LoadPlanResult> {
  const plan = await requirePlan(deps, input);
  if (!['approved', 'executing'].includes(plan.state) || !plan.approvedAt) {
    throw new WorkflowError(`Plan ${plan.planId} is ${plan.state}, not approved. Nothing was changed.`);
  }
  const log = auditor(deps, input.projectId, null);
  const item = (resourceId: string): SleepItem => ({ projectId: input.projectId, planId: input.planId, resourceId });
  const byKind = (kind: PlanActionKind) => plan.actions.filter((a) => a.kind === kind).map((a) => item(a.resourceId));

  for (const a of plan.actions.filter((x) => x.kind === 'rds-snapshot-and-delete')) {
    await log('save-config', 'skipped', 'Putting RDS to sleep is not supported in this version. It was left running.', {
      resourceId: a.resourceId,
    });
  }

  const result = {
    projectId: input.projectId,
    planId: input.planId,
    instances: byKind('ec2-image-and-terminate'),
    volumes: byKind('ebs-snapshot-and-delete'),
    addresses: byKind('eip-record-and-release'),
  };
  await log(
    'StartSleep',
    'success',
    `Putting to sleep: ${result.instances.length} EC2 instance(s), ${result.volumes.length} unattached volume(s), ${result.addresses.length} Elastic IP(s).`,
  );
  return result;
}

// ---------------------------------------------------------------------------------------------
// EC2 instance: capture config -> AMI (with reboot) -> wait available -> terminate
// ---------------------------------------------------------------------------------------------

export async function instanceStart(input: StepInput, deps: SleepDeps): Promise<RestorePointResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'save-config', failedRestorePoint(input.resourceId), async (setStep) => {
    const plan = await requirePlan(deps, input);
    // Rules 1 + 3 before we even take a restore point.
    assertInApprovedPlan(plan, input.projectId, input.resourceId, 'ec2-image-and-terminate');
    const instance = await describeInstance(deps, input.resourceId);
    if (!instance) throw new WorkflowError(`${input.resourceId} no longer exists, so there is nothing to put to sleep.`);
    assertNotSystemResource(input.resourceId, instance.Tags);
    const state = instance.State?.Name;
    if (state !== 'running' && state !== 'stopped') {
      throw new WorkflowError(`${input.resourceId} is ${state ?? 'in an unknown state'}; it must be running or stopped. Nothing was changed.`);
    }

    const volumeIds = (instance.BlockDeviceMappings ?? []).map((m) => m.Ebs?.VolumeId).filter((v): v is string => !!v);
    const volumes = volumeIds.length ? ((await deps.ec2.send(new DescribeVolumesCommand({ VolumeIds: volumeIds }))).Volumes ?? []) : [];
    const userData = await deps.ec2.send(new DescribeInstanceAttributeCommand({ InstanceId: input.resourceId, Attribute: 'userData' }));
    const addresses = await deps.ec2.send(
      new DescribeAddressesCommand({ Filters: [{ Name: 'instance-id', Values: [input.resourceId] }] }),
    );
    const now = deps.now().toISOString();
    const manifestInput = {
      projectId: input.projectId,
      instance,
      volumes,
      userDataBase64: userData.UserData?.Value,
      elasticIp: addresses.Addresses?.[0],
      now,
    };
    // Throws ManifestError if something needed to relaunch is missing, BEFORE an AMI exists.
    buildEc2Manifest({ ...manifestInput, amiId: 'ami-pending' });

    setStep('create-restore-point');
    const amiId = await findOrCreateImage(deps, input);

    setStep('save-config');
    const manifest = buildEc2Manifest({ ...manifestInput, amiId });
    const record = toManifestRecord(manifest, now);
    await deps.files.put(record.s3Key, manifest);
    await deps.store.putManifest(record);
    await log('save-config', 'success', `Saved the configuration (${manifest.instanceType}, ${manifest.blockDeviceMappings.length} volume(s)) to ${record.s3Key}.`, {
      after: { s3Key: record.s3Key },
    });
    await log('create-restore-point', 'success', `Creating AMI ${amiId} with reboot.`, { after: { amiId } });
    return { resourceId: input.resourceId, ok: true, error: null, restorePointId: amiId, startedAt: now, ready: false };
  });
}

export interface CheckInput extends StepInput {
  restorePointId: string;
  startedAt: string;
}

export async function instanceCheck(input: CheckInput, deps: SleepDeps): Promise<RestorePointResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'restore-point-ready', failedRestorePoint(input.resourceId), async () => {
    let image;
    try {
      image = (await deps.ec2.send(new DescribeImagesCommand({ ImageIds: [input.restorePointId] }))).Images?.[0];
    } catch (e) {
      // Right after CreateImage the new ID may not be visible yet.
      if (!isNotFound(e)) throw e;
    }
    if (image?.State === 'available') {
      await deps.store.setRestorePointState(input.projectId, input.resourceId, 'available');
      await log('restore-point-ready', 'success', `AMI ${input.restorePointId} is available.`, { after: { amiId: input.restorePointId } });
      return { ...notReady(input, input.restorePointId, input.startedAt), ready: true };
    }
    if (image?.State && FAILED_IMAGE_STATES.includes(image.State)) {
      await deps.store.setRestorePointState(input.projectId, input.resourceId, 'failed');
      throw new WorkflowError(`AMI ${input.restorePointId} ended as "${image.State}". ${input.resourceId} was not touched.`);
    }
    if (minutesSince(input.startedAt, deps.now()) > IMAGE_TIMEOUT_MINUTES) {
      await deps.store.setRestorePointState(input.projectId, input.resourceId, 'failed');
      throw new WorkflowError(`AMI ${input.restorePointId} was not ready after ${IMAGE_TIMEOUT_MINUTES} minutes. ${input.resourceId} was not touched.`);
    }
    return notReady(input, input.restorePointId, input.startedAt);
  });
}

export async function instanceFinish(input: StepInput, deps: SleepDeps): Promise<StepResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'delete', failedStep(input.resourceId), async () => {
    const instance = await describeInstance(deps, input.resourceId);
    const state = instance?.State?.Name;
    if (!instance || (state && GONE_INSTANCE_STATES.includes(state))) {
      // A retry after a terminate that already went through.
      await log('delete', 'success', `${input.resourceId} is already terminated.`);
      return { resourceId: input.resourceId, ok: true, error: null };
    }

    // Safety rules 1-4, right before the destructive call: plan re-read now, tags read live now.
    const plan = await requirePlan(deps, input);
    const record = await deps.store.getManifest(input.projectId, input.resourceId);
    assertDestructiveActionAllowed({
      plan,
      projectId: input.projectId,
      resourceId: input.resourceId,
      kind: 'ec2-image-and-terminate',
      liveTags: instance.Tags,
      manifest: record,
    });

    // Volumes kept on termination are inside the AMI (D6); without this they would survive as
    // orphans and keep costing. Only volumes that are in the manifest, i.e. in the AMI.
    const manifest = (await deps.files.get(record!.s3Key)) as Ec2Manifest;
    for (const b of volumesToDeleteWithInstance(manifest)) {
      await deps.ec2.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: input.resourceId,
          BlockDeviceMappings: [{ DeviceName: b.deviceName, Ebs: { DeleteOnTermination: true } }],
        }),
      );
    }

    await deps.ec2.send(new TerminateInstancesCommand({ InstanceIds: [input.resourceId] }));
    await log('delete', 'success', `Terminated ${input.resourceId}. It comes back from AMI ${record!.restorePointId} on wake.`, {
      before: { state },
      after: { state: 'shutting-down', restorePointId: record!.restorePointId },
    });
    return { resourceId: input.resourceId, ok: true, error: null };
  });
}

// ---------------------------------------------------------------------------------------------
// Unattached EBS volume: snapshot -> wait completed -> delete (not restored on wake)
// ---------------------------------------------------------------------------------------------

function assertUnattached(volume: Volume, volumeId: string): void {
  const attachedTo = volume.Attachments?.find((a) => a.InstanceId)?.InstanceId;
  if (volume.State === 'in-use' || attachedTo) {
    throw new WorkflowError(
      `${volumeId} is attached to ${attachedTo ?? 'an instance'} now, but the plan expected it unattached. It was not touched.`,
    );
  }
}

export async function volumeStart(input: StepInput, deps: SleepDeps): Promise<RestorePointResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'save-config', failedRestorePoint(input.resourceId), async (setStep) => {
    const plan = await requirePlan(deps, input);
    assertInApprovedPlan(plan, input.projectId, input.resourceId, 'ebs-snapshot-and-delete');
    const volume = await describeVolume(deps, input.resourceId);
    if (!volume) throw new WorkflowError(`${input.resourceId} no longer exists, so there is nothing to put to sleep.`);
    assertNotSystemResource(input.resourceId, volume.Tags);
    assertUnattached(volume, input.resourceId);
    const now = deps.now().toISOString();
    buildEbsManifest({ projectId: input.projectId, volume, snapshotId: 'snap-pending', now });

    setStep('create-restore-point');
    const snapshotId = await findOrCreateSnapshot(deps, input);

    setStep('save-config');
    const manifest = buildEbsManifest({ projectId: input.projectId, volume, snapshotId, now });
    const record = toManifestRecord(manifest, now);
    await deps.files.put(record.s3Key, manifest);
    await deps.store.putManifest(record);
    await log('save-config', 'success', `Saved the volume settings (${manifest.sizeGiB} GiB ${manifest.volumeType}) to ${record.s3Key}.`, {
      after: { s3Key: record.s3Key },
    });
    await log('create-restore-point', 'success', `Creating snapshot ${snapshotId}.`, { after: { snapshotId } });
    return { resourceId: input.resourceId, ok: true, error: null, restorePointId: snapshotId, startedAt: now, ready: false };
  });
}

export async function volumeCheck(input: CheckInput, deps: SleepDeps): Promise<RestorePointResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'restore-point-ready', failedRestorePoint(input.resourceId), async () => {
    let snapshot;
    try {
      snapshot = (await deps.ec2.send(new DescribeSnapshotsCommand({ SnapshotIds: [input.restorePointId] }))).Snapshots?.[0];
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    if (snapshot?.State === 'completed') {
      await deps.store.setRestorePointState(input.projectId, input.resourceId, 'available');
      await log('restore-point-ready', 'success', `Snapshot ${input.restorePointId} is complete.`, { after: { snapshotId: input.restorePointId } });
      return { ...notReady(input, input.restorePointId, input.startedAt), ready: true };
    }
    if (snapshot?.State === 'error') {
      await deps.store.setRestorePointState(input.projectId, input.resourceId, 'failed');
      throw new WorkflowError(`Snapshot ${input.restorePointId} failed. ${input.resourceId} was not touched.`);
    }
    if (minutesSince(input.startedAt, deps.now()) > SNAPSHOT_TIMEOUT_MINUTES) {
      await deps.store.setRestorePointState(input.projectId, input.resourceId, 'failed');
      throw new WorkflowError(`Snapshot ${input.restorePointId} was not complete after ${SNAPSHOT_TIMEOUT_MINUTES} minutes. ${input.resourceId} was not touched.`);
    }
    return notReady(input, input.restorePointId, input.startedAt);
  });
}

export async function volumeFinish(input: StepInput, deps: SleepDeps): Promise<StepResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'delete', failedStep(input.resourceId), async () => {
    const volume = await describeVolume(deps, input.resourceId);
    if (!volume || volume.State === 'deleted' || volume.State === 'deleting') {
      await log('delete', 'success', `${input.resourceId} is already deleted.`);
      return { resourceId: input.resourceId, ok: true, error: null };
    }
    assertUnattached(volume, input.resourceId);
    const plan = await requirePlan(deps, input);
    const record = await deps.store.getManifest(input.projectId, input.resourceId);
    assertDestructiveActionAllowed({
      plan,
      projectId: input.projectId,
      resourceId: input.resourceId,
      kind: 'ebs-snapshot-and-delete',
      liveTags: volume.Tags,
      manifest: record,
    });
    await deps.ec2.send(new DeleteVolumeCommand({ VolumeId: input.resourceId }));
    await log('delete', 'success', `Deleted ${input.resourceId}. Snapshot ${record!.restorePointId} keeps its data (not restored automatically on wake).`, {
      before: { state: volume.State },
      after: { state: 'deleted', restorePointId: record!.restorePointId },
    });
    return { resourceId: input.resourceId, ok: true, error: null };
  });
}

// ---------------------------------------------------------------------------------------------
// Elastic IP: record -> release (runs after the instances; never re-allocated on wake)
// ---------------------------------------------------------------------------------------------

export async function addressRelease(input: StepInput, deps: SleepDeps): Promise<StepResult> {
  const log = auditor(deps, input.projectId, input.resourceId);
  return guarded(input, log, 'save-config', failedStep(input.resourceId), async (setStep) => {
    const plan = await requirePlan(deps, input);
    assertInApprovedPlan(plan, input.projectId, input.resourceId, 'eip-record-and-release');
    const address = await describeAddress(deps, input.resourceId);
    if (!address) {
      await log('delete', 'success', `${input.resourceId} is already released.`);
      return { resourceId: input.resourceId, ok: true, error: null };
    }
    assertNotSystemResource(input.resourceId, address.Tags);

    // Never pull the address out from under something that is still running: that would break
    // an app the plan did not put to sleep (or whose sleep failed).
    if (address.AssociationId) {
      const owner = address.InstanceId ? await describeInstance(deps, address.InstanceId) : null;
      const ownerState = owner?.State?.Name;
      const ownerGone = address.InstanceId !== undefined && (!owner || (ownerState !== undefined && GONE_INSTANCE_STATES.includes(ownerState)));
      if (!ownerGone) {
        const holder = address.InstanceId ? `${address.InstanceId}, which is ${ownerState ?? 'running'}` : (address.NetworkInterfaceId ?? 'another resource');
        const message = `${address.PublicIp ?? input.resourceId} is still attached to ${holder}. It was not released, so that keeps working.`;
        await log('save-config', 'skipped', message);
        return { resourceId: input.resourceId, ok: false, error: message };
      }
    }

    const now = deps.now().toISOString();
    const manifest = buildEipManifest({ projectId: input.projectId, address, now });
    const record = toManifestRecord(manifest, now);
    await deps.files.put(record.s3Key, manifest);
    await deps.store.putManifest(record);
    await log('save-config', 'success', `Recorded ${manifest.publicIp} (${manifest.allocationId}).`, { after: { s3Key: record.s3Key } });

    setStep('delete');
    assertDestructiveActionAllowed({
      plan: await requirePlan(deps, input),
      projectId: input.projectId,
      resourceId: input.resourceId,
      kind: 'eip-record-and-release',
      liveTags: address.Tags,
      manifest: await deps.store.getManifest(input.projectId, input.resourceId),
    });
    if (address.AssociationId) {
      try {
        await deps.ec2.send(new DisassociateAddressCommand({ AssociationId: address.AssociationId }));
      } catch (e) {
        if (!isNotFound(e)) throw e; // the terminate already detached it
      }
    }
    try {
      await deps.ec2.send(new ReleaseAddressCommand({ AllocationId: input.resourceId }));
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    await log('delete', 'success', `Released ${manifest.publicIp}. It is not re-allocated on wake; the wake link sends visitors to the new address.`, {
      before: { publicIp: manifest.publicIp },
      after: { released: true },
    });
    return { resourceId: input.resourceId, ok: true, error: null };
  });
}

// ---------------------------------------------------------------------------------------------
// Finish, failures, fail-safe
// ---------------------------------------------------------------------------------------------

export interface FinishInput extends PlanRef {
  instanceResults: ItemResult[];
  volumeResults: ItemResult[];
  addressResults: ItemResult[];
}

export interface FinishResult {
  planState: FinalPlanState;
  projectStatus: FinalProjectStatus;
  done: number;
  total: number;
}

const MAX_ERROR_MESSAGE = 900;

/**
 * Final state (Urja's SleepProject contract, docs/sync/urja.md):
 *   everything slept                   -> plan completed,        project sleeping (app URL cleared)
 *   nothing slept                      -> plan failed,           project awake (nothing deleted, the app still runs)
 *   some slept, every instance is gone -> plan partially-failed, project sleeping + errorMessage
 *   some slept, an instance may run    -> plan partially-failed, project error + errorMessage
 * The wake link refuses to wake an 'error' project so it never launches a copy next to a running
 * instance. Once every instance is gone that cannot happen, so a leftover volume or address must
 * not cost the owner their wake link.
 */
export async function finish(input: FinishInput, deps: SleepDeps): Promise<FinishResult> {
  const log = auditor(deps, input.projectId, null);
  const plan = await requirePlan(deps, input);
  const results = [...input.instanceResults, ...input.volumeResults, ...input.addressResults];
  const byId = new Map(results.map((r) => [r.resourceId, r]));
  const destructive = plan.actions.filter((a) => DESTRUCTIVE_ACTION_KINDS.includes(a.kind));
  const instances = destructive.filter((a) => a.kind === 'ec2-image-and-terminate');

  // A step can crash after TerminateInstances went through (its result then says failed). Ask EC2,
  // so the project is never marked 'awake' with an app that is already gone.
  const goneAnyway = new Set<string>();
  for (const a of instances) {
    if (byId.get(a.resourceId)?.ok) continue;
    try {
      const live = await describeInstance(deps, a.resourceId);
      if (!live || GONE_INSTANCE_STATES.includes(live.State?.Name ?? '')) goneAnyway.add(a.resourceId);
    } catch (e) {
      console.warn(`could not re-check ${a.resourceId}`, describeError(e));
    }
  }
  const isDone = (resourceId: string) => byId.get(resourceId)?.ok === true || goneAnyway.has(resourceId);
  const done = destructive.filter((a) => isDone(a.resourceId));
  const notDone = destructive.filter((a) => !isDone(a.resourceId));
  const allInstancesGone = instances.length > 0 && instances.every((a) => isDone(a.resourceId));

  const planState: FinalPlanState = notDone.length === 0 ? 'completed' : done.length === 0 ? 'failed' : 'partially-failed';
  const projectStatus: FinalProjectStatus =
    planState === 'completed' ? 'sleeping' : planState === 'failed' ? 'awake' : allInstancesGone ? 'sleeping' : 'error';
  const reasons = notDone.map((a) => `${a.resourceId} (${byId.get(a.resourceId)?.error ?? 'not supported in this version'})`);
  const summary =
    planState === 'completed'
      ? `All ${done.length} resource(s) are asleep.`
      : `Put ${done.length} of ${destructive.length} resource(s) to sleep. Not done: ${reasons.join('; ')}`;
  const errorMessage = planState === 'partially-failed' ? `${summary}. See the audit log.`.slice(0, MAX_ERROR_MESSAGE) : null;

  const outcome = await deps.store.finishSleep({
    projectId: input.projectId,
    planId: input.planId,
    planState,
    projectStatus,
    errorMessage,
    now: deps.now().toISOString(),
  });
  const recheck = goneAnyway.size ? ` EC2 shows ${[...goneAnyway].join(', ')} already terminated.` : '';
  if (outcome === 'conflict') {
    await log('FinishSleep', 'failure', `${summary}${recheck} Could not record the final state: the plan or project changed while the workflow ran.`);
  } else {
    await log('FinishSleep', planState === 'completed' ? 'success' : 'failure', `${summary}${recheck}`, {
      after: { planState, projectStatus },
    });
  }
  return { planState, projectStatus, done: done.length, total: destructive.length };
}

export interface RecordFailureInput extends SleepItem {
  sleepStep: SleepStep;
  error?: { Error?: string; Cause?: string };
}

/** Catch target when a step crashed (Lambda error after retries, timeout). */
export async function recordFailure(input: RecordFailureInput, deps: SleepDeps): Promise<StepResult> {
  let reason = input.error?.Error ?? 'unknown error';
  try {
    const cause = JSON.parse(input.error?.Cause ?? '{}') as { errorMessage?: string };
    if (cause.errorMessage) reason = `${reason}: ${cause.errorMessage}`;
  } catch {
    if (input.error?.Cause) reason = `${reason}: ${input.error.Cause}`;
  }
  const message = `This step stopped unexpectedly (${reason}). ${input.resourceId} was left as it was at that point.`;
  await auditor(deps, input.projectId, input.resourceId)(input.sleepStep, 'failure', message);
  return { resourceId: input.resourceId, ok: false, error: message };
}

/**
 * True when every instance in the plan is gone from EC2 and has a ready AMI, i.e. the project
 * really is asleep and the wake link can bring it back. Any doubt (no instances, an instance
 * still running, an AMI not confirmed, EC2 or DynamoDB not answering) gives false.
 */
async function everyInstanceAsleep(deps: SleepDeps, ref: PlanRef): Promise<boolean> {
  try {
    const plan = await requirePlan(deps, ref);
    const instances = plan.actions.filter((a) => a.kind === 'ec2-image-and-terminate');
    if (instances.length === 0) return false;
    for (const a of instances) {
      // The restore point first: without a ready AMI there is nothing to wake, so EC2 is not asked.
      const manifest = await deps.store.getManifest(ref.projectId, a.resourceId);
      if (manifest?.kind !== 'ec2-instance' || manifest.restorePointState !== 'available') return false;
      const live = await describeInstance(deps, a.resourceId);
      if (live && !GONE_INSTANCE_STATES.includes(live.State?.Name ?? '')) return false;
    }
    return true;
  } catch (e) {
    console.warn('fail-safe could not re-check the instances', describeError(e));
    return false;
  }
}

/**
 * Catch target for the whole workflow. Like finish, it asks EC2 what actually happened:
 *   every instance gone, each with a ready AMI -> plan partially-failed, project sleeping + errorMessage
 *                                                 (the wake link keeps working)
 *   otherwise                                  -> plan failed, project error + errorMessage
 *                                                 (the wake link never starts a copy next to a running server)
 * The audit log stays the source of truth for the volumes and addresses.
 */
export async function failSafe(input: PlanRef & { error?: { Error?: string; Cause?: string } }, deps: SleepDeps): Promise<{ recorded: boolean }> {
  const asleep = await everyInstanceAsleep(deps, input);
  const message = asleep
    ? 'The sleep workflow stopped unexpectedly after every server was saved and shut down, so the wake link still works. A volume or address may have been left awake: check the audit log.'
    : 'The sleep workflow stopped unexpectedly. Some resources may already be asleep: check the audit log before trying again.';
  const outcome = await deps.store.finishSleep({
    projectId: input.projectId,
    planId: input.planId,
    planState: asleep ? 'partially-failed' : 'failed',
    projectStatus: asleep ? 'sleeping' : 'error',
    errorMessage: message,
    now: deps.now().toISOString(),
  });
  const recheck = asleep ? ' EC2 shows every server in the plan terminated, each with a ready AMI.' : '';
  await auditor(deps, input.projectId, null)('FinishSleep', 'failure', `${message}${recheck} (${input.error?.Error ?? 'unknown error'})`, {
    after: { planState: asleep ? 'partially-failed' : 'failed', projectStatus: asleep ? 'sleeping' : 'error' },
  });
  return { recorded: outcome === 'ok' };
}
