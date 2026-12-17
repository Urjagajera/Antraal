import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  CreateImageCommand,
  DescribeAddressesCommand,
  DescribeImagesCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  ModifyInstanceAttributeCommand,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type Instance,
} from '@aws-sdk/client-ec2';
import { buildRunInstancesInput } from '@antraal/core';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderPage } from '../app/server.mjs';
import { runSpike, SpikeError, type SpikeDeps, type SpikeOptions } from '../scripts/spike';

const OLD = 'i-0old1111111111111';
const NEW = 'i-0new2222222222222';
const AMI = 'ami-0spike00000000000';
const OLD_URL = 'http://13.200.1.1/';
const NEW_HOST = 'ec2-3-110-2-2.ap-south-1.compute.amazonaws.com';
const USER_DATA_B64 = Buffer.from('#!/bin/bash\necho hi\n').toString('base64');

const notes = [
  { name: 'Asha', message: 'Hello from day one', createdAt: '2026-12-17T19:00:00Z', instanceId: OLD },
  { name: 'Ravi', message: 'Tags & <angle> brackets', createdAt: '2026-12-17T19:05:00Z', instanceId: OLD },
];

const cfn = mockClient(CloudFormationClient);
const ec2 = mockClient(EC2Client);

const runningOld: Instance = {
  InstanceId: OLD,
  ImageId: 'ami-0al2023',
  InstanceType: 't3.micro',
  SubnetId: 'subnet-1',
  VpcId: 'vpc-1',
  Placement: { AvailabilityZone: 'ap-south-1a' },
  SecurityGroups: [{ GroupId: 'sg-1' }],
  IamInstanceProfile: { Arn: 'arn:aws:iam::123456789012:instance-profile/demo' },
  PublicIpAddress: '13.200.1.1',
  RootDeviceType: 'ebs',
  State: { Name: 'running' },
  Tags: [
    { Key: 'project', Value: 'antraal-demo' },
    { Key: 'Name', Value: 'campus-guestbook' },
    { Key: 'aws:cloudformation:stack-name', Value: 'AntraalDemo' },
  ],
  BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root', DeleteOnTermination: true } }],
};

/** A virtual clock: sleep() moves time forward, so polling loops run instantly. */
function makeDeps(overrides: Partial<SpikeDeps> & { newAppHealthyAfterMs?: number; newInstallOn?: string } = {}) {
  let clock = Date.parse('2026-12-18T04:00:00.000Z');
  let launchedAt: number | null = null;
  const log: string[] = [];
  ec2.on(RunInstancesCommand).callsFake(() => {
    launchedAt = clock;
    return { Instances: [{ InstanceId: NEW }] };
  });
  const page = (servedBy: string, installedOn: string) =>
    renderPage({
      notes: [...notes].reverse(),
      instance: { instanceId: servedBy, az: 'ap-south-1a' },
      install: { instanceId: installedOn, installedAt: '2026-12-17T18:00:00Z' },
      startedAt: 'x',
    });
  const fakeFetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.hostname === '13.200.1.1') {
      return new Response(url.pathname === '/health' ? '{"status":"ok"}' : page(OLD, OLD), { status: 200 });
    }
    if (url.hostname === NEW_HOST) {
      const ready = launchedAt !== null && clock - launchedAt >= (overrides.newAppHealthyAfterMs ?? 90_000);
      if (!ready) throw new TypeError('fetch failed');
      return new Response(url.pathname === '/health' ? '{"status":"ok"}' : page(NEW, overrides.newInstallOn ?? OLD), {
        status: 200,
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  const deps: SpikeDeps = {
    cfn: new CloudFormationClient({ region: 'ap-south-1' }),
    ec2: new EC2Client({ region: 'ap-south-1' }),
    fetch: fakeFetch,
    confirm: async () => true,
    log: (line) => log.push(line),
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    pollMs: 5000,
    ...overrides,
  };
  return { deps, log };
}

const opts: SpikeOptions = {
  stackName: 'AntraalDemo',
  projectId: 'antraal-demo',
  skipConfirm: false,
  imageTimeoutSeconds: 900,
  healthTimeoutSeconds: 600,
};

beforeEach(() => {
  cfn.reset();
  ec2.reset();
  cfn.on(DescribeStacksCommand).resolves({
    Stacks: [
      {
        StackName: 'AntraalDemo',
        CreationTime: new Date(),
        StackStatus: 'CREATE_COMPLETE',
        Outputs: [
          { OutputKey: 'InstanceId', OutputValue: OLD },
          { OutputKey: 'AppUrl', OutputValue: OLD_URL },
        ],
      },
    ],
  });
  ec2.on(DescribeInstancesCommand, { InstanceIds: [OLD] }).resolves({ Reservations: [{ Instances: [runningOld] }] });
  ec2
    .on(DescribeInstancesCommand, { InstanceIds: [NEW] })
    .resolvesOnce({ Reservations: [{ Instances: [{ InstanceId: NEW, State: { Name: 'pending' } }] }] })
    .resolves({
      Reservations: [{ Instances: [{ InstanceId: NEW, State: { Name: 'running' }, PublicDnsName: NEW_HOST }] }],
    });
  ec2.on(DescribeVolumesCommand).resolves({
    Volumes: [{ VolumeId: 'vol-root', Size: 8, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', Encrypted: false }],
  });
  ec2.on(DescribeInstanceAttributeCommand).resolves({ UserData: { Value: USER_DATA_B64 } });
  ec2.on(DescribeAddressesCommand).resolves({
    Addresses: [{ AllocationId: 'eipalloc-1', PublicIp: '13.200.1.1', InstanceId: OLD }],
  });
  ec2.on(CreateImageCommand).resolves({ ImageId: AMI });
  ec2
    .on(DescribeImagesCommand)
    .resolvesOnce({ Images: [{ ImageId: AMI, State: 'pending' }] })
    .resolves({ Images: [{ ImageId: AMI, State: 'available', BlockDeviceMappings: [{ Ebs: { SnapshotId: 'snap-1' } }] }] });
  ec2.on(TerminateInstancesCommand).resolves({});
});

describe('go/no-go spike', () => {
  it('sleeps and wakes the demo instance and reports GO when the data is the same', async () => {
    const { deps } = makeDeps();
    const report = await runSpike(opts, deps);

    expect(report.go).toBe(true);
    expect(report.verdict).toMatch(/^GO/);
    expect(report.newInstanceId).toBe(NEW);
    expect(report.newAppUrl).toBe(`http://${NEW_HOST}:80/`);
    expect(report.snapshotIds).toEqual(['snap-1']);
    expect(report.before.notes).toEqual(['Tags & <angle> brackets', 'Hello from day one']);
    expect(report.sameNotes).toBe(true);
    expect(report.diskRestored).toBe(true);
    expect(report.wakeSeconds).toBeGreaterThanOrEqual(90);
    expect(report.wakeSeconds).toBeLessThan(300);

    // AMI with reboot, tagged for cleanup.
    const createImage = ec2.commandCalls(CreateImageCommand)[0]!.args[0].input;
    expect(createImage.NoReboot).toBe(false);
    expect(createImage.TagSpecifications?.map((t) => t.ResourceType)).toEqual(['image', 'snapshot']);

    // Relaunch uses exactly what the wake workflow will send, with the user data still base64.
    const run = ec2.commandCalls(RunInstancesCommand)[0]!.args[0].input;
    expect(run).toEqual(buildRunInstancesInput(report.manifest));
    expect(run.UserData).toBe(USER_DATA_B64);
    expect(run.ImageId).toBe(AMI);
    expect(run.NetworkInterfaces?.[0]?.AssociatePublicIpAddress).toBe(true);
  });

  it('terminates only after the AMI is available', async () => {
    const { deps } = makeDeps();
    await runSpike(opts, deps);
    const calls = ec2.calls().map((c) => c.args[0].constructor.name);
    const lastImageCheck = calls.lastIndexOf('DescribeImagesCommand');
    expect(calls.indexOf('TerminateInstancesCommand')).toBeGreaterThan(lastImageCheck);
    expect(ec2.commandCalls(TerminateInstancesCommand)[0]!.args[0].input).toEqual({ InstanceIds: [OLD] });
    expect(ec2.commandCalls(ModifyInstanceAttributeCommand)).toHaveLength(0);
  });

  it('refuses an instance that is not tagged as the demo', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [OLD] }).resolves({
      Reservations: [{ Instances: [{ ...runningOld, Tags: [{ Key: 'Name', Value: 'someone-else' }] }] }],
    });
    const { deps } = makeDeps();
    await expect(runSpike(opts, deps)).rejects.toThrow(/not tagged project=antraal-demo/);
    expect(ec2.commandCalls(CreateImageCommand)).toHaveLength(0);
    expect(ec2.commandCalls(TerminateInstancesCommand)).toHaveLength(0);
  });

  it('refuses an Antraal system resource even if it has the demo tag', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [OLD] }).resolves({
      Reservations: [{ Instances: [{ ...runningOld, Tags: [...runningOld.Tags!, { Key: 'antraal:system', Value: 'true' }] }] }],
    });
    const { deps } = makeDeps();
    await expect(runSpike(opts, deps)).rejects.toThrow(/system resource/);
    expect(ec2.commandCalls(CreateImageCommand)).toHaveLength(0);
  });

  it('changes nothing when the person does not type the instance ID', async () => {
    const { deps } = makeDeps({ confirm: async () => false });
    await expect(runSpike(opts, deps)).rejects.toThrow(SpikeError);
    expect(ec2.commandCalls(CreateImageCommand)).toHaveLength(0);
  });

  it('never terminates when the AMI fails', async () => {
    ec2.on(DescribeImagesCommand).resolves({ Images: [{ ImageId: AMI, State: 'failed' }] });
    const { deps } = makeDeps();
    await expect(runSpike(opts, deps)).rejects.toThrow(/failed. Nothing was terminated/);
    expect(ec2.commandCalls(TerminateInstancesCommand)).toHaveLength(0);
  });

  it('never terminates when the AMI takes too long', async () => {
    ec2.on(DescribeImagesCommand).resolves({ Images: [{ ImageId: AMI, State: 'pending' }] });
    const { deps } = makeDeps();
    await expect(runSpike({ ...opts, imageTimeoutSeconds: 60 }, deps)).rejects.toThrow(/not available after 60s/);
    expect(ec2.commandCalls(TerminateInstancesCommand)).toHaveLength(0);
  });

  it('says NO-GO when the woken app never answers', async () => {
    const { deps } = makeDeps({ newAppHealthyAfterMs: 60 * 60 * 1000 });
    const report = await runSpike(opts, deps);
    expect(report.go).toBe(false);
    expect(report.verdict).toMatch(/did not pass the health check/);
    expect(report.newInstanceId).toBe(NEW);
  });

  it('says NO-GO when the app is too slow to come back', async () => {
    const { deps } = makeDeps({ newAppHealthyAfterMs: 6 * 60 * 1000 });
    const report = await runSpike(opts, deps);
    expect(report.go).toBe(false);
    expect(report.wakeSeconds).toBeGreaterThanOrEqual(360);
  });

  it('says NO-GO when the disk did not come back from the AMI', async () => {
    const { deps } = makeDeps({ newInstallOn: NEW });
    const report = await runSpike(opts, deps);
    expect(report.sameNotes).toBe(true);
    expect(report.diskRestored).toBe(false);
    expect(report.go).toBe(false);
  });
});
