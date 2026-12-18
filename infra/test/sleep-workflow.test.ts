/**
 * Runs the synthesized SleepProject definition locally (aws-local-stepfunctions) against the real
 * step code in packages/workflows, with a small fake EC2. This checks the wiring CDK produces:
 * JSONPaths, Choice rules, Map/Parallel results, Retry and Catch, and what reaches Finish.
 */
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
} from '@aws-sdk/client-ec2';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mockClient } from 'aws-sdk-client-mock';
import { StateMachine } from 'aws-local-stepfunctions';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Plan, PlanAction } from '@antraal/core';
import { MAX_STEP_RETRIES } from '../../packages/workflows/src/sleep/errors';
import { handleSleepStep, type SleepEvent } from '../../packages/workflows/src/sleep/handler';
import type { SleepDeps } from '../../packages/workflows/src/sleep/steps';
import { MemoryManifestFiles, MemorySleepStore } from '../../packages/workflows/src/sleep/store';
import { addAntraalStacks } from '../lib/app';
import { SLEEP_STATE_MACHINE_NAME, SLEEP_STEP_RETRIES } from '../lib/config';

// --- The definition, as CloudFormation will create it -------------------------------------------
const template = Template.fromStack(addAntraalStacks(new App(), { dashboardDir: '/nonexistent-dashboard-build' }).core);
const [machineResource] = Object.values(template.findResources('AWS::StepFunctions::StateMachine'));
const FAKE_ARN = 'arn:aws:lambda:ap-south-1:123456789012:function:SleepSteps';
const parts = machineResource!.Properties.DefinitionString['Fn::Join'][1] as unknown[];
const definition = JSON.parse(parts.map((p) => (typeof p === 'string' ? p : FAKE_ARN)).join(''));

type AslState = { Type: string; Retry?: Array<{ MaxAttempts: number }>; Catch?: unknown[]; Branches?: AslMachine[]; ItemProcessor?: AslMachine };
type AslMachine = { States: Record<string, AslState> };
function allStates(m: AslMachine): Array<[string, AslState]> {
  return Object.entries(m.States).flatMap(([name, s]) => [
    [name, s] as [string, AslState],
    ...(s.Branches ?? []).flatMap(allStates),
    ...(s.ItemProcessor ? allStates(s.ItemProcessor) : []),
  ]);
}
const states = allStates(definition);
const taskNames = states.filter(([, s]) => s.Type === 'Task').map(([n]) => n);
const waitNames = states.filter(([, s]) => s.Type === 'Wait').map(([n]) => n);

// --- A small AWS account: one instance with two volumes, one leftover volume, one Elastic IP ---
const P = 'proj1';
const PLAN = 'plan1';
const INSTANCE = 'i-0app';
const ROOT = 'vol-0root';
const DATA = 'vol-0data';
const VOLUME = 'vol-0old';
const EIP = 'eipalloc-0ip';

const action = (resourceId: string, kind: PlanAction['kind'], resourceType: PlanAction['resourceType']): PlanAction => ({
  resourceId,
  resourceType,
  kind,
  restorePoint: 'none',
  restoredOnWake: false,
  estCostBefore: null,
  estCostAfter: null,
  notes: [],
});

const plan = (overrides: Partial<Plan> = {}): Plan => ({
  planId: PLAN,
  projectId: P,
  state: 'executing',
  actions: [
    action(INSTANCE, 'ec2-image-and-terminate', 'ec2-instance'),
    action(ROOT, 'ebs-covered-by-ami', 'ebs-volume'),
    action(DATA, 'ebs-covered-by-ami', 'ebs-volume'),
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
  executionArn: `arn:aws:states:ap-south-1:123456789012:execution:${SLEEP_STATE_MACHINE_NAME}:sleep-${P}-${PLAN}`,
  ...overrides,
});

const ec2 = mockClient(EC2Client);
const notFound = (name: string) => Object.assign(new Error(`${name}: not found`), { name });

/** Answers like EC2 would, and changes state on terminate / delete / release. */
function fakeEc2(opts: { amiStates: string[]; snapshotStates: string[] }) {
  const world = { instance: 'running', volumeDeleted: false, addressAssociated: true, addressReleased: false };
  const amiStates = [...opts.amiStates];
  const snapshotStates = [...opts.snapshotStates];
  const next = (list: string[]) => (list.length > 1 ? list.shift()! : list[0]!);
  const instance = () => ({
    InstanceId: INSTANCE,
    ImageId: 'ami-al2023',
    InstanceType: 't3.micro' as const,
    SubnetId: 'subnet-1',
    VpcId: 'vpc-1',
    Placement: { AvailabilityZone: 'ap-south-1a' },
    SecurityGroups: [{ GroupId: 'sg-1' }],
    PublicIpAddress: '13.200.1.1',
    RootDeviceType: 'ebs' as const,
    State: { Name: world.instance as 'running' },
    Tags: [{ Key: 'project', Value: 'antraal-demo' }],
    BlockDeviceMappings: [
      { DeviceName: '/dev/xvda', Ebs: { VolumeId: ROOT, DeleteOnTermination: true } },
      { DeviceName: '/dev/sdf', Ebs: { VolumeId: DATA, DeleteOnTermination: false } },
    ],
  });
  const address = () => ({
    AllocationId: EIP,
    PublicIp: '13.200.1.1',
    Tags: [],
    ...(world.addressAssociated ? { InstanceId: INSTANCE, AssociationId: 'eipassoc-1' } : {}),
  });

  ec2.reset();
  ec2.on(DescribeInstancesCommand).callsFake(() => ({ Reservations: [{ Instances: [instance()] }] }));
  ec2.on(DescribeInstanceAttributeCommand).resolves({ UserData: { Value: 'IyEvYmluL2Jhc2g=' } });
  ec2.on(DescribeVolumesCommand).callsFake((input) => {
    if (input.VolumeIds?.includes(VOLUME)) {
      if (world.volumeDeleted) throw notFound('InvalidVolume.NotFound');
      return { Volumes: [{ VolumeId: VOLUME, Size: 1, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', State: 'available', Attachments: [] }] };
    }
    return {
      Volumes: [
        { VolumeId: ROOT, Size: 8, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a' },
        { VolumeId: DATA, Size: 2, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a' },
      ],
    };
  });
  ec2.on(DescribeAddressesCommand).callsFake((input) => {
    if (world.addressReleased) {
      if (input.AllocationIds) throw notFound('InvalidAllocationID.NotFound');
      return { Addresses: [] };
    }
    if (input.Filters) return { Addresses: world.addressAssociated ? [address()] : [] };
    return { Addresses: [address()] };
  });
  ec2.on(DescribeImagesCommand).callsFake((input) =>
    input.ImageIds ? { Images: [{ ImageId: 'ami-0rp', State: next(amiStates) }] } : { Images: [] },
  );
  ec2.on(CreateImageCommand).resolves({ ImageId: 'ami-0rp' });
  ec2.on(DescribeSnapshotsCommand).callsFake((input) =>
    input.SnapshotIds ? { Snapshots: [{ SnapshotId: 'snap-0rp', State: next(snapshotStates) }] } : { Snapshots: [] },
  );
  ec2.on(CreateSnapshotCommand).resolves({ SnapshotId: 'snap-0rp' });
  ec2.on(ModifyInstanceAttributeCommand).resolves({});
  ec2.on(TerminateInstancesCommand).callsFake(() => {
    world.instance = 'shutting-down';
    return {};
  });
  ec2.on(DeleteVolumeCommand).callsFake(() => {
    world.volumeDeleted = true;
    return {};
  });
  ec2.on(DisassociateAddressCommand).callsFake(() => {
    world.addressAssociated = false;
    return {};
  });
  ec2.on(ReleaseAddressCommand).callsFake(() => {
    world.addressReleased = true;
    return {};
  });
  return world;
}

let store: MemorySleepStore;
let deps: SleepDeps;
let invocations: SleepEvent['step'][];

beforeEach(() => {
  store = new MemorySleepStore();
  store.plans.set(PLAN, plan());
  store.projects.set(P, { status: 'sleeping-in-progress', errorMessage: null, currentAppUrl: 'http://13.200.1.1/' });
  let id = 0;
  deps = { ec2: new EC2Client({ region: 'ap-south-1' }), store, files: new MemoryManifestFiles(), now: () => new Date(), newId: () => `a${++id}` };
  invocations = [];
});

/** Runs the whole state machine. `crash` makes the Lambda throw for one step, like a timeout would. */
function runSleep(crash?: SleepEvent['step']) {
  const invoke = async (payload: unknown) => {
    const input = payload as SleepEvent;
    invocations.push(input.step);
    if (input.step === crash) throw new Error('Task timed out after 60.00 seconds');
    // Lambda returns JSON: anything that does not survive serialization would not reach the next state.
    return JSON.parse(JSON.stringify(await handleSleepStep(input, deps)));
  };
  const machine = new StateMachine(definition);
  return machine.run(
    { projectId: P, planId: PLAN },
    {
      overrides: {
        taskResourceLocalHandlers: Object.fromEntries(taskNames.map((n) => [n, invoke])),
        waitTimeOverrides: Object.fromEntries(waitNames.map((n) => [n, 0])),
        retryIntervalOverrides: Object.fromEntries(taskNames.map((n) => [n, 0])),
      },
      // Step Functions sets this per attempt; the runner does not, so every attempt reads 0 here.
      context: { State: { RetryCount: 0 } },
    },
  ).result;
}

const ec2Order = () => ec2.calls().map((c) => (c.args[0] as object).constructor.name.replace('Command', ''));
const stepsOf = (resourceId: string) => store.audits.filter((a) => a.resourceId === resourceId).map((a) => `${a.action}:${a.result}`);

describe('SleepProject definition', () => {
  it('is named as the planner and projects routes expect, and retries as often as the steps assume', () => {
    expect(machineResource!.Properties.StateMachineName).toBe(SLEEP_STATE_MACHINE_NAME);
    expect(SLEEP_STEP_RETRIES).toBe(MAX_STEP_RETRIES);
    for (const name of taskNames) {
      const s = states.find(([n]) => n === name)![1];
      expect(s.Retry?.[0]?.MaxAttempts, name).toBe(SLEEP_STEP_RETRIES);
    }
  });

  it('catches a crash in every per-resource step, and around the whole run', () => {
    const perResource = taskNames.filter((n) => /^(Instance|Volume|Elastic IP):/.test(n) && !n.endsWith('(crashed)'));
    expect(perResource).toHaveLength(7);
    for (const name of perResource) expect(states.find(([n]) => n === name)![1].Catch, name).toHaveLength(1);
    expect(definition.States['Sleep project'].Catch).toHaveLength(1);
  });
});

describe('SleepProject, run locally against the real step code', () => {
  it('puts the whole project to sleep, restore points first, and releases the IP after terminating', async () => {
    const world = fakeEc2({ amiStates: ['pending', 'pending', 'available'], snapshotStates: ['pending', 'completed'] });
    const outcome = await runSleep();

    expect(outcome).toEqual({ planState: 'completed', projectStatus: 'sleeping', done: 3, total: 3 });
    expect(store.plans.get(PLAN)!.state).toBe('completed');
    expect(store.projects.get(P)).toMatchObject({ status: 'sleeping', currentAppUrl: null });
    expect(world).toEqual({ instance: 'shutting-down', volumeDeleted: true, addressAssociated: false, addressReleased: true });

    // What the progress page reads, in order, per resource.
    expect(stepsOf(INSTANCE)).toEqual(['save-config:success', 'create-restore-point:success', 'restore-point-ready:success', 'delete:success']);
    expect(stepsOf(VOLUME)).toEqual(['save-config:success', 'create-restore-point:success', 'restore-point-ready:success', 'delete:success']);
    expect(stepsOf(EIP)).toEqual(['save-config:success', 'delete:success']);

    const order = ec2Order();
    expect(order.indexOf('CreateImage')).toBeLessThan(order.indexOf('TerminateInstances'));
    expect(order.indexOf('TerminateInstances')).toBeLessThan(order.indexOf('ReleaseAddress'));
    expect(order.filter((c) => c === 'CreateImage')).toHaveLength(1);
    expect(ec2.commandCalls(ModifyInstanceAttributeCommand)[0]!.args[0].input.BlockDeviceMappings).toEqual([
      { DeviceName: '/dev/sdf', Ebs: { DeleteOnTermination: true } },
    ]);
    expect(invocations.filter((s) => s === 'instance-check')).toHaveLength(3);
  });

  it('keeps the instance and its IP when the AMI fails, and still sleeps the leftover volume', async () => {
    const world = fakeEc2({ amiStates: ['pending', 'failed'], snapshotStates: ['completed'] });
    const outcome = await runSleep();

    expect(outcome).toMatchObject({ planState: 'partially-failed', projectStatus: 'error', done: 1, total: 3 });
    expect(world).toMatchObject({ instance: 'running', volumeDeleted: true, addressReleased: false });
    expect(ec2Order()).not.toContain('TerminateInstances');
    expect(stepsOf(INSTANCE).at(-1)).toBe('restore-point-ready:failure');
    expect(stepsOf(EIP)).toEqual(['save-config:skipped']);
    expect(store.projects.get(P)!.errorMessage).toMatch(/i-0app \(AMI ami-0rp ended as "failed"/);
  });

  it('records a step that keeps crashing, and carries on with the other resources', async () => {
    const world = fakeEc2({ amiStates: ['available'], snapshotStates: ['completed'] });
    const outcome = await runSleep('instance-finish');

    expect(invocations.filter((s) => s === 'instance-finish')).toHaveLength(1 + SLEEP_STEP_RETRIES);
    expect(world).toMatchObject({ instance: 'running', volumeDeleted: true });
    expect(stepsOf(INSTANCE).at(-1)).toBe('delete:failure');
    expect(store.audits.find((a) => a.resourceId === INSTANCE && a.action === 'delete')!.details).toMatch(/stopped unexpectedly.*timed out/);
    expect(outcome).toMatchObject({ planState: 'partially-failed', projectStatus: 'error' });
  });

  it('never leaves the project stuck: a crash outside the steps goes to Fail safe', async () => {
    fakeEc2({ amiStates: ['available'], snapshotStates: ['completed'] });
    await expect(runSleep('load-plan')).rejects.toThrow(/SleepFailed|stopped unexpectedly/);

    expect(invocations).toEqual(['load-plan', 'load-plan', 'load-plan', 'fail-safe']);
    expect(ec2.calls()).toHaveLength(0);
    expect(store.plans.get(PLAN)!.state).toBe('failed');
    expect(store.projects.get(P)).toMatchObject({ status: 'error', currentAppUrl: 'http://13.200.1.1/' });
  });

  it('does nothing at all for a plan that was never approved', async () => {
    fakeEc2({ amiStates: ['available'], snapshotStates: ['completed'] });
    store.plans.set(PLAN, plan({ state: 'draft', approvedAt: null }));
    store.projects.set(P, { status: 'awake', errorMessage: null, currentAppUrl: 'http://13.200.1.1/' });
    await expect(runSleep()).rejects.toThrow();

    expect(ec2.calls()).toHaveLength(0);
    expect(store.plans.get(PLAN)!.state).toBe('draft');
    expect(store.projects.get(P)!.status).toBe('awake');
  });
});
