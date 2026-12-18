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
  EC2Client,
  ModifyInstanceAttributeCommand,
  ReleaseAddressCommand,
  TerminateInstancesCommand,
  type Instance,
} from '@aws-sdk/client-ec2';
import { SLEEP_WORKFLOW_ACTOR, type Plan, type PlanAction } from '@antraal/core';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { handleSleepStep } from './handler';
import {
  addressRelease,
  failSafe,
  finish,
  instanceCheck,
  instanceFinish,
  instanceStart,
  loadPlan,
  recordFailure,
  restorePointImageName,
  volumeCheck,
  volumeFinish,
  volumeStart,
  type ItemResult,
  type SleepDeps,
} from './steps';
import { MemoryManifestFiles, MemorySleepStore } from './store';

const P = 'proj1';
const PLAN = 'plan1';
const INSTANCE = 'i-0app';
const VOLUME = 'vol-0old';
const ROOT = 'vol-0root';
const DATA = 'vol-0data';
const EIP = 'eipalloc-0ip';
const AMI = 'ami-0rp';
const SNAP = 'snap-0rp';
const T0 = Date.parse('2026-12-19T04:00:00.000Z');

const ec2 = mockClient(EC2Client);

function action(resourceId: string, kind: PlanAction['kind'], resourceType: PlanAction['resourceType']): PlanAction {
  return { resourceId, resourceType, kind, restorePoint: 'none', restoredOnWake: false, estCostBefore: null, estCostAfter: null, notes: [] };
}

function plan(overrides: Partial<Plan> = {}): Plan {
  return {
    planId: PLAN,
    projectId: P,
    state: 'executing',
    actions: [
      action(INSTANCE, 'ec2-image-and-terminate', 'ec2-instance'),
      action(ROOT, 'ebs-covered-by-ami', 'ebs-volume'),
      action(VOLUME, 'ebs-snapshot-and-delete', 'ebs-volume'),
      action(EIP, 'eip-record-and-release', 'elastic-ip'),
      action('notes-table', 'leave-untouched', 'dynamodb-table'),
    ],
    costBefore: null,
    costAfter: null,
    warnings: [],
    createdAt: '2026-12-19T03:00:00.000Z',
    approvedAt: '2026-12-19T03:59:00.000Z',
    approvedBy: 'user:abc',
    executionArn: 'arn:aws:states:ap-south-1:123456789012:execution:antraal-sleep-project:sleep-proj1-plan1',
    ...overrides,
  };
}

const runningInstance = (overrides: Partial<Instance> = {}): Instance => ({
  InstanceId: INSTANCE,
  ImageId: 'ami-al2023',
  InstanceType: 't3.micro',
  SubnetId: 'subnet-1',
  VpcId: 'vpc-1',
  Placement: { AvailabilityZone: 'ap-south-1a' },
  SecurityGroups: [{ GroupId: 'sg-1' }],
  IamInstanceProfile: { Arn: 'arn:aws:iam::123456789012:instance-profile/app' },
  PublicIpAddress: '13.200.1.1',
  RootDeviceType: 'ebs',
  State: { Name: 'running' },
  Tags: [{ Key: 'project', Value: 'antraal-demo' }],
  BlockDeviceMappings: [
    { DeviceName: '/dev/xvda', Ebs: { VolumeId: ROOT, DeleteOnTermination: true } },
    { DeviceName: '/dev/sdf', Ebs: { VolumeId: DATA, DeleteOnTermination: false } },
  ],
  ...overrides,
});

let store: MemorySleepStore;
let files: MemoryManifestFiles;
let clock: number;
let deps: SleepDeps;
const item = (resourceId: string, retryCount = 0) => ({ projectId: P, planId: PLAN, resourceId, retryCount });
const audits = (resourceId: string | null) => store.audits.filter((a) => a.resourceId === resourceId);
const lastAudit = (resourceId: string | null) => audits(resourceId).at(-1)!;
const calls = (command: Parameters<typeof ec2.commandCalls>[0]) => ec2.commandCalls(command).length;

beforeEach(() => {
  ec2.reset();
  store = new MemorySleepStore();
  files = new MemoryManifestFiles();
  clock = T0;
  let id = 0;
  deps = { ec2: new EC2Client({ region: 'ap-south-1' }), store, files, now: () => new Date(clock), newId: () => `a${++id}` };
  store.plans.set(PLAN, plan());
  store.projects.set(P, { status: 'sleeping-in-progress', errorMessage: null, currentAppUrl: 'http://old-host/' });

  ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({ Reservations: [{ Instances: [runningInstance()] }] });
  ec2.on(DescribeVolumesCommand, { VolumeIds: [ROOT, DATA] }).resolves({
    Volumes: [
      { VolumeId: ROOT, Size: 8, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a' },
      { VolumeId: DATA, Size: 2, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a' },
    ],
  });
  ec2.on(DescribeVolumesCommand, { VolumeIds: [VOLUME] }).resolves({
    Volumes: [{ VolumeId: VOLUME, Size: 1, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', State: 'available', Attachments: [] }],
  });
  ec2.on(DescribeInstanceAttributeCommand).resolves({ UserData: { Value: 'IyEvYmluL2Jhc2g=' } });
  ec2.on(DescribeAddressesCommand, { Filters: [{ Name: 'instance-id', Values: [INSTANCE] }] }).resolves({
    Addresses: [{ AllocationId: EIP, PublicIp: '13.200.1.1', InstanceId: INSTANCE, AssociationId: 'eipassoc-1' }],
  });
  ec2.on(DescribeImagesCommand).resolves({ Images: [] });
  ec2.on(CreateImageCommand).resolves({ ImageId: AMI });
  ec2.on(DescribeSnapshotsCommand).resolves({ Snapshots: [] });
  ec2.on(CreateSnapshotCommand).resolves({ SnapshotId: SNAP });
});

/** Runs start + check(available) so the instance has a ready restore point. */
async function instanceWithReadyAmi() {
  await instanceStart(item(INSTANCE), deps);
  ec2.on(DescribeImagesCommand, { ImageIds: [AMI] }).resolves({ Images: [{ ImageId: AMI, State: 'available' }] });
  await instanceCheck({ ...item(INSTANCE), restorePointId: AMI, startedAt: new Date(T0).toISOString() }, deps);
}

describe('loadPlan', () => {
  it('splits the approved plan into instances, unattached volumes and Elastic IPs', async () => {
    const res = await loadPlan({ projectId: P, planId: PLAN }, deps);
    expect(res.instances).toEqual([{ projectId: P, planId: PLAN, resourceId: INSTANCE }]);
    expect(res.volumes.map((v) => v.resourceId)).toEqual([VOLUME]);
    expect(res.addresses.map((a) => a.resourceId)).toEqual([EIP]);
    expect(lastAudit(null)).toMatchObject({ action: 'StartSleep', actor: SLEEP_WORKFLOW_ACTOR, result: 'success' });
  });

  it('accepts a plan the planner has not marked executing yet (it starts us first)', async () => {
    store.plans.set(PLAN, plan({ state: 'approved' }));
    await expect(loadPlan({ projectId: P, planId: PLAN }, deps)).resolves.toBeTruthy();
  });

  it('refuses a plan that was never approved (safety rule 1)', async () => {
    store.plans.set(PLAN, plan({ state: 'draft', approvedAt: null }));
    await expect(loadPlan({ projectId: P, planId: PLAN }, deps)).rejects.toThrow(/not approved/);
  });

  it('marks RDS actions as skipped, because RDS sleep is not supported', async () => {
    store.plans.set(PLAN, plan({ actions: [...plan().actions, action('db-1', 'rds-snapshot-and-delete', 'rds-instance')] }));
    await loadPlan({ projectId: P, planId: PLAN }, deps);
    expect(lastAudit('db-1')).toMatchObject({ action: 'save-config', result: 'skipped' });
  });
});

describe('EC2 instance', () => {
  it('saves the manifest and starts an AMI with reboot, tagged for cleanup', async () => {
    const res = await instanceStart(item(INSTANCE), deps);
    expect(res).toMatchObject({ ok: true, restorePointId: AMI, ready: false });

    const create = ec2.commandCalls(CreateImageCommand)[0]!.args[0].input;
    expect(create).toMatchObject({ InstanceId: INSTANCE, NoReboot: false, Name: restorePointImageName(item(INSTANCE)) });
    expect(create.TagSpecifications?.map((t) => t.ResourceType)).toEqual(['image', 'snapshot']);
    expect(create.TagSpecifications?.[0]?.Tags).toContainEqual({ Key: 'antraal:plan', Value: PLAN });

    const record = await store.getManifest(P, INSTANCE);
    expect(record).toMatchObject({ restorePointId: AMI, restorePointState: 'pending', kind: 'ec2-instance' });
    const manifest = await files.get(record!.s3Key);
    expect(manifest).toMatchObject({ amiId: AMI, instanceType: 't3.micro', userDataBase64: 'IyEvYmluL2Jhc2g=', hadPublicIp: true });

    const steps = audits(INSTANCE);
    expect(steps.map((a) => [a.action, a.result])).toEqual([
      ['save-config', 'success'],
      ['create-restore-point', 'success'],
    ]);
    expect(steps[1]!.timestamp > steps[0]!.timestamp).toBe(true);
  });

  it('reuses the AMI it already started when the step is retried', async () => {
    ec2.on(DescribeImagesCommand).resolves({ Images: [{ ImageId: AMI, State: 'pending' }] });
    const res = await instanceStart(item(INSTANCE), deps);
    expect(res.restorePointId).toBe(AMI);
    expect(calls(CreateImageCommand)).toBe(0);
  });

  it('never takes a restore point of an Antraal system resource (safety rule 4)', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({
      Reservations: [{ Instances: [runningInstance({ Tags: [{ Key: 'antraal:system', Value: 'true' }] })] }],
    });
    const res = await instanceStart(item(INSTANCE), deps);
    expect(res.ok).toBe(false);
    expect(calls(CreateImageCommand)).toBe(0);
    expect(lastAudit(INSTANCE)).toMatchObject({ action: 'save-config', result: 'failure' });
  });

  it('never touches an instance that is not in the approved plan (safety rule 3)', async () => {
    const res = await instanceStart(item('i-0stranger'), deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not in approved plan/);
    expect(calls(DescribeInstancesCommand)).toBe(0);
  });

  it('creates no AMI when the manifest cannot be built', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({
      Reservations: [{ Instances: [runningInstance({ SecurityGroups: [] })] }],
    });
    const res = await instanceStart(item(INSTANCE), deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/no security groups/);
    expect(calls(CreateImageCommand)).toBe(0);
  });

  it('lets Step Functions retry throttling, then records a failure once retries run out', async () => {
    const throttled = Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded', $metadata: { httpStatusCode: 503 } });
    ec2.on(CreateImageCommand).rejects(throttled);
    await expect(instanceStart(item(INSTANCE, 0), deps)).rejects.toThrow('Rate exceeded');
    expect(store.audits.filter((a) => a.result === 'failure')).toHaveLength(0);

    const res = await instanceStart(item(INSTANCE, 2), deps);
    expect(res).toMatchObject({ ok: false, error: 'RequestLimitExceeded: Rate exceeded' });
    expect(lastAudit(INSTANCE)).toMatchObject({ action: 'create-restore-point', result: 'failure' });
  });

  it('waits while the AMI is pending, then marks the restore point available', async () => {
    await instanceStart(item(INSTANCE), deps);
    const check = { ...item(INSTANCE), restorePointId: AMI, startedAt: new Date(T0).toISOString() };
    ec2.on(DescribeImagesCommand, { ImageIds: [AMI] }).resolves({ Images: [{ ImageId: AMI, State: 'pending' }] });
    expect(await instanceCheck(check, deps)).toMatchObject({ ok: true, ready: false });

    ec2.on(DescribeImagesCommand, { ImageIds: [AMI] }).resolves({ Images: [{ ImageId: AMI, State: 'available' }] });
    expect(await instanceCheck(check, deps)).toMatchObject({ ok: true, ready: true, restorePointId: AMI });
    expect((await store.getManifest(P, INSTANCE))!.restorePointState).toBe('available');
    expect(lastAudit(INSTANCE)).toMatchObject({ action: 'restore-point-ready', result: 'success' });
  });

  it('treats a not-yet-visible AMI as pending', async () => {
    ec2.on(DescribeImagesCommand, { ImageIds: [AMI] }).rejects(Object.assign(new Error('nope'), { name: 'InvalidAMIID.NotFound' }));
    const res = await instanceCheck({ ...item(INSTANCE), restorePointId: AMI, startedAt: new Date(T0).toISOString() }, deps);
    expect(res).toMatchObject({ ok: true, ready: false });
  });

  it('gives up on a failed or very slow AMI and leaves the instance alone', async () => {
    await instanceStart(item(INSTANCE), deps);
    ec2.on(DescribeImagesCommand, { ImageIds: [AMI] }).resolves({ Images: [{ ImageId: AMI, State: 'failed' }] });
    const failed = await instanceCheck({ ...item(INSTANCE), restorePointId: AMI, startedAt: new Date(T0).toISOString() }, deps);
    expect(failed).toMatchObject({ ok: false });
    expect((await store.getManifest(P, INSTANCE))!.restorePointState).toBe('failed');

    ec2.on(DescribeImagesCommand, { ImageIds: [AMI] }).resolves({ Images: [{ ImageId: AMI, State: 'pending' }] });
    clock = T0 + 46 * 60_000;
    const slow = await instanceCheck({ ...item(INSTANCE), restorePointId: AMI, startedAt: new Date(T0).toISOString() }, deps);
    expect(slow.error).toMatch(/not ready after 45 minutes/);
    expect(calls(TerminateInstancesCommand)).toBe(0);
  });

  it('terminates only after the AMI is available, deleting the volumes the AMI already holds', async () => {
    await instanceWithReadyAmi();
    const res = await instanceFinish(item(INSTANCE), deps);
    expect(res.ok).toBe(true);
    const modify = ec2.commandCalls(ModifyInstanceAttributeCommand).map((c) => c.args[0].input);
    expect(modify).toEqual([{ InstanceId: INSTANCE, BlockDeviceMappings: [{ DeviceName: '/dev/sdf', Ebs: { DeleteOnTermination: true } }] }]);
    expect(ec2.commandCalls(TerminateInstancesCommand)[0]!.args[0].input).toEqual({ InstanceIds: [INSTANCE] });
    expect(lastAudit(INSTANCE)).toMatchObject({ action: 'delete', result: 'success' });
  });

  it('refuses to terminate while the restore point is still pending (safety rule 2)', async () => {
    await instanceStart(item(INSTANCE), deps);
    const res = await instanceFinish(item(INSTANCE), deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/pending, not available/);
    expect(calls(TerminateInstancesCommand)).toBe(0);
  });

  it('re-reads the plan right before terminating (safety rules 1 + 3)', async () => {
    await instanceWithReadyAmi();
    store.plans.set(PLAN, plan({ state: 'failed' }));
    const res = await instanceFinish(item(INSTANCE), deps);
    expect(res.error).toMatch(/not approved/);
    expect(calls(TerminateInstancesCommand)).toBe(0);
  });

  it('reads tags live right before terminating (safety rule 4)', async () => {
    await instanceWithReadyAmi();
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({
      Reservations: [{ Instances: [runningInstance({ Tags: [{ Key: 'antraal:system', Value: 'true' }] })] }],
    });
    const res = await instanceFinish(item(INSTANCE), deps);
    expect(res.error).toMatch(/antraal:system/);
    expect(calls(TerminateInstancesCommand)).toBe(0);
  });

  it('counts an instance that is already terminated as done (retried step)', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({
      Reservations: [{ Instances: [runningInstance({ State: { Name: 'terminated' } })] }],
    });
    const res = await instanceFinish(item(INSTANCE), deps);
    expect(res.ok).toBe(true);
    expect(calls(TerminateInstancesCommand)).toBe(0);
  });
});

describe('unattached EBS volume', () => {
  const check = () => ({ ...item(VOLUME), restorePointId: SNAP, startedAt: new Date(T0).toISOString() });

  it('snapshots, waits for completion, then deletes', async () => {
    expect(await volumeStart(item(VOLUME), deps)).toMatchObject({ ok: true, restorePointId: SNAP });
    expect(ec2.commandCalls(CreateSnapshotCommand)[0]!.args[0].input.VolumeId).toBe(VOLUME);

    ec2.on(DescribeSnapshotsCommand, { SnapshotIds: [SNAP] }).resolves({ Snapshots: [{ SnapshotId: SNAP, State: 'pending' }] });
    expect(await volumeCheck(check(), deps)).toMatchObject({ ready: false });
    expect(await volumeFinish(item(VOLUME), deps)).toMatchObject({ ok: false });
    expect(calls(DeleteVolumeCommand)).toBe(0);

    ec2.on(DescribeSnapshotsCommand, { SnapshotIds: [SNAP] }).resolves({ Snapshots: [{ SnapshotId: SNAP, State: 'completed' }] });
    expect(await volumeCheck(check(), deps)).toMatchObject({ ready: true });
    expect(await volumeFinish(item(VOLUME), deps)).toMatchObject({ ok: true });
    expect(ec2.commandCalls(DeleteVolumeCommand)[0]!.args[0].input).toEqual({ VolumeId: VOLUME });
  });

  it('reuses its own snapshot on retry', async () => {
    ec2.on(DescribeSnapshotsCommand).resolves({ Snapshots: [{ SnapshotId: SNAP, State: 'pending' }] });
    expect((await volumeStart(item(VOLUME), deps)).restorePointId).toBe(SNAP);
    expect(calls(CreateSnapshotCommand)).toBe(0);
  });

  it('leaves a volume alone if someone attached it after the plan was made', async () => {
    ec2.on(DescribeVolumesCommand, { VolumeIds: [VOLUME] }).resolves({
      Volumes: [{ VolumeId: VOLUME, Size: 1, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', State: 'in-use', Attachments: [{ InstanceId: 'i-0other' }] }],
    });
    const res = await volumeStart(item(VOLUME), deps);
    expect(res.error).toMatch(/attached to i-0other/);
    expect(calls(CreateSnapshotCommand)).toBe(0);
  });

  it('records a failed snapshot and keeps the volume', async () => {
    await volumeStart(item(VOLUME), deps);
    ec2.on(DescribeSnapshotsCommand, { SnapshotIds: [SNAP] }).resolves({ Snapshots: [{ SnapshotId: SNAP, State: 'error' }] });
    expect(await volumeCheck(check(), deps)).toMatchObject({ ok: false });
    expect(await volumeFinish(item(VOLUME), deps)).toMatchObject({ ok: false });
    expect(calls(DeleteVolumeCommand)).toBe(0);
  });
});

describe('Elastic IP', () => {
  const address = (extra: Record<string, unknown> = {}) => ({ AllocationId: EIP, PublicIp: '13.200.1.1', Tags: [], ...extra });

  it('is not released while its instance is still running (that instance keeps its address)', async () => {
    ec2.on(DescribeAddressesCommand, { AllocationIds: [EIP] }).resolves({
      Addresses: [address({ InstanceId: INSTANCE, AssociationId: 'eipassoc-1' })],
    });
    const res = await addressRelease(item(EIP), deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/still attached to i-0app, which is running/);
    expect(lastAudit(EIP)).toMatchObject({ action: 'save-config', result: 'skipped' });
    expect(calls(ReleaseAddressCommand)).toBe(0);
  });

  it('detaches and releases once the instance is shutting down', async () => {
    ec2.on(DescribeAddressesCommand, { AllocationIds: [EIP] }).resolves({
      Addresses: [address({ InstanceId: INSTANCE, AssociationId: 'eipassoc-1' })],
    });
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({
      Reservations: [{ Instances: [runningInstance({ State: { Name: 'shutting-down' } })] }],
    });
    const res = await addressRelease(item(EIP), deps);
    expect(res.ok).toBe(true);
    expect(ec2.commandCalls(DisassociateAddressCommand)[0]!.args[0].input).toEqual({ AssociationId: 'eipassoc-1' });
    expect(ec2.commandCalls(ReleaseAddressCommand)[0]!.args[0].input).toEqual({ AllocationId: EIP });
    expect(await store.getManifest(P, EIP)).toMatchObject({ kind: 'elastic-ip', restorePointState: 'none' });
    expect(audits(EIP).map((a) => [a.action, a.result])).toEqual([
      ['save-config', 'success'],
      ['delete', 'success'],
    ]);
  });

  it('releases an unattached address and counts an already-released one as done', async () => {
    ec2.on(DescribeAddressesCommand, { AllocationIds: [EIP] }).resolves({ Addresses: [address()] });
    expect((await addressRelease(item(EIP), deps)).ok).toBe(true);
    expect(calls(DisassociateAddressCommand)).toBe(0);

    ec2.reset();
    ec2.on(DescribeAddressesCommand).rejects(Object.assign(new Error('gone'), { name: 'InvalidAllocationID.NotFound' }));
    expect((await addressRelease(item(EIP), deps)).ok).toBe(true);
    expect(calls(ReleaseAddressCommand)).toBe(0);
  });

  it('never releases an Antraal system address', async () => {
    ec2.on(DescribeAddressesCommand, { AllocationIds: [EIP] }).resolves({
      Addresses: [address({ Tags: [{ Key: 'antraal:system', Value: 'true' }] })],
    });
    expect((await addressRelease(item(EIP), deps)).ok).toBe(false);
    expect(calls(ReleaseAddressCommand)).toBe(0);
  });
});

describe('finish', () => {
  const r = (resourceId: string, kind: ItemResult['kind'], ok: boolean, error: string | null = null): ItemResult => ({ resourceId, kind, ok, error });
  const run = (results: ItemResult[]) =>
    finish(
      {
        projectId: P,
        planId: PLAN,
        instanceResults: results.filter((x) => x.kind === 'ec2-instance'),
        volumeResults: results.filter((x) => x.kind === 'ebs-volume'),
        addressResults: results.filter((x) => x.kind === 'elastic-ip'),
      },
      deps,
    );

  it('marks the plan completed and the project asleep when everything slept', async () => {
    const res = await run([r(INSTANCE, 'ec2-instance', true), r(VOLUME, 'ebs-volume', true), r(EIP, 'elastic-ip', true)]);
    expect(res).toEqual({ planState: 'completed', projectStatus: 'sleeping', done: 3, total: 3 });
    expect(store.plans.get(PLAN)!.state).toBe('completed');
    expect(store.projects.get(P)).toMatchObject({ status: 'sleeping', currentAppUrl: null, errorMessage: null });
  });

  it('reports a partial sleep honestly, with the reasons', async () => {
    const res = await run([r(INSTANCE, 'ec2-instance', false, 'AMI failed'), r(VOLUME, 'ebs-volume', true), r(EIP, 'elastic-ip', false, 'still attached')]);
    expect(res.planState).toBe('partially-failed');
    expect(store.projects.get(P)!.status).toBe('error');
    expect(store.projects.get(P)!.errorMessage).toMatch(/Put 1 of 3 .*i-0app \(AMI failed\).*eipalloc-0ip \(still attached\)/);
  });

  it('keeps the wake link working when every instance is gone and only a leftover failed', async () => {
    const res = await run([r(INSTANCE, 'ec2-instance', true), r(VOLUME, 'ebs-volume', false, 'snapshot failed'), r(EIP, 'elastic-ip', true)]);
    expect(res).toMatchObject({ planState: 'partially-failed', projectStatus: 'sleeping' });
    expect(store.projects.get(P)).toMatchObject({ status: 'sleeping', currentAppUrl: null });
    expect(store.projects.get(P)!.errorMessage).toMatch(/vol-0old \(snapshot failed\)/);
  });

  it('asks EC2 before trusting a failed instance result (the step may have crashed after terminating)', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({
      Reservations: [{ Instances: [runningInstance({ State: { Name: 'terminated' } })] }],
    });
    const res = await run([r(INSTANCE, 'ec2-instance', false, 'Lambda timed out'), r(VOLUME, 'ebs-volume', false, 'y'), r(EIP, 'elastic-ip', false, 'z')]);
    expect(res).toMatchObject({ planState: 'partially-failed', projectStatus: 'sleeping', done: 1 });
    expect(lastAudit(null).details).toMatch(/EC2 shows i-0app already terminated/);
  });

  it('puts the project back to awake when nothing was put to sleep', async () => {
    const res = await run([r(INSTANCE, 'ec2-instance', false, 'x'), r(VOLUME, 'ebs-volume', false, 'y'), r(EIP, 'elastic-ip', false, 'z')]);
    expect(res).toMatchObject({ planState: 'failed', projectStatus: 'awake' });
    expect(store.projects.get(P)).toMatchObject({ status: 'awake', currentAppUrl: 'http://old-host/' });
  });

  it('counts unsupported destructive actions (RDS) as not done', async () => {
    store.plans.set(PLAN, plan({ actions: [action(INSTANCE, 'ec2-image-and-terminate', 'ec2-instance'), action('db-1', 'rds-snapshot-and-delete', 'rds-instance')] }));
    const res = await run([r(INSTANCE, 'ec2-instance', true)]);
    expect(res.planState).toBe('partially-failed');
    expect(store.projects.get(P)!.errorMessage).toMatch(/db-1 \(not supported in this version\)/);
  });

  it('does not overwrite a plan or project that changed meanwhile', async () => {
    store.projects.get(P)!.status = 'awake';
    await run([r(INSTANCE, 'ec2-instance', true), r(VOLUME, 'ebs-volume', true), r(EIP, 'elastic-ip', true)]);
    expect(store.plans.get(PLAN)!.state).toBe('executing');
    expect(lastAudit(null).details).toMatch(/Could not record the final state/);
  });
});

describe('failures and dispatch', () => {
  it('records a crashed step on the right progress step', async () => {
    const res = await recordFailure(
      { ...item(INSTANCE), sleepStep: 'delete', error: { Error: 'Lambda.Unknown', Cause: JSON.stringify({ errorMessage: 'Task timed out' }) } },
      deps,
    );
    expect(res).toMatchObject({ ok: false, resourceId: INSTANCE });
    expect(lastAudit(INSTANCE)).toMatchObject({ action: 'delete', result: 'failure' });
    expect(lastAudit(INSTANCE).details).toMatch(/Lambda.Unknown: Task timed out/);
  });

  it('fail-safe marks the plan failed and the project as needing attention', async () => {
    expect(await failSafe({ projectId: P, planId: PLAN, error: { Error: 'States.Runtime' } }, deps)).toEqual({ recorded: true });
    expect(store.plans.get(PLAN)!.state).toBe('failed');
    expect(store.projects.get(P)!.status).toBe('error');
  });

  it('fail-safe keeps the wake link working when EC2 shows every server gone with a ready AMI', async () => {
    await instanceWithReadyAmi();
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({
      Reservations: [{ Instances: [runningInstance({ State: { Name: 'terminated' } })] }],
    });
    expect(await failSafe({ projectId: P, planId: PLAN, error: { Error: 'States.Runtime' } }, deps)).toEqual({ recorded: true });
    expect(store.plans.get(PLAN)!.state).toBe('partially-failed');
    expect(store.projects.get(P)).toMatchObject({ status: 'sleeping', currentAppUrl: null });
    expect(store.projects.get(P)!.errorMessage).toMatch(/wake link still works/);
    expect(lastAudit(null).details).toMatch(/EC2 shows every server in the plan terminated/);
  });

  it('fail-safe stays on error when a gone server has no confirmed AMI, or EC2 does not answer', async () => {
    await instanceStart(item(INSTANCE), deps); // AMI still pending
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).resolves({ Reservations: [] });
    await failSafe({ projectId: P, planId: PLAN }, deps);
    expect(store.projects.get(P)!.status).toBe('error');

    store.plans.set(PLAN, plan());
    store.projects.set(P, { status: 'sleeping-in-progress', errorMessage: null, currentAppUrl: 'http://old-host/' });
    await instanceWithReadyAmi();
    ec2.on(DescribeInstancesCommand, { InstanceIds: [INSTANCE] }).rejects(new Error('throttled'));
    await failSafe({ projectId: P, planId: PLAN }, deps);
    expect(store.plans.get(PLAN)!.state).toBe('failed');
    expect(store.projects.get(P)).toMatchObject({ status: 'error', currentAppUrl: 'http://old-host/' });
  });

  it('routes each task to its step and rejects unknown steps', async () => {
    const res = await handleSleepStep({ step: 'load-plan', projectId: P, planId: PLAN }, deps);
    expect(res).toMatchObject({ planId: PLAN });
    await expect(handleSleepStep({ step: 'nope' } as never, deps)).rejects.toThrow(/Unknown sleep step/);
  });
});
