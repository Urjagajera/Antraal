import { describe, expect, it } from 'vitest';
import {
  ManifestError,
  buildEbsManifest,
  buildEc2Manifest,
  buildEipManifest,
  buildRunInstancesInput,
  manifestS3Key,
  toManifestRecord,
  volumesToDeleteWithInstance,
  type BuildEc2ManifestInput,
  type SdkInstance,
} from './manifest';

const NOW = '2026-12-18T06:00:00.000Z';

// Shaped like a real DescribeInstances response for the demo app.
const instance = (): SdkInstance => ({
  InstanceId: 'i-app',
  ImageId: 'ami-original',
  InstanceType: 't3.micro',
  SubnetId: 'subnet-1',
  VpcId: 'vpc-1',
  Placement: { AvailabilityZone: 'ap-south-1a' },
  SecurityGroups: [{ GroupId: 'sg-web' }],
  IamInstanceProfile: { Arn: 'arn:aws:iam::123456789012:instance-profile/demo' },
  KeyName: 'demo-key',
  PublicIpAddress: '13.0.0.1',
  RootDeviceType: 'ebs',
  Tags: [
    { Key: 'Name', Value: 'demo-app' },
    { Key: 'aws:cloudformation:stack-name', Value: 'DemoStack' },
  ],
  BlockDeviceMappings: [
    { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root', DeleteOnTermination: true } },
    { DeviceName: '/dev/sdf', Ebs: { VolumeId: 'vol-data', DeleteOnTermination: false } },
  ],
});

const input = (overrides: Partial<BuildEc2ManifestInput> = {}): BuildEc2ManifestInput => ({
  projectId: 'demo',
  instance: instance(),
  volumes: [
    { VolumeId: 'vol-root', Size: 8, VolumeType: 'gp3', Encrypted: false, Iops: 3000, Throughput: 125 },
    { VolumeId: 'vol-data', Size: 2, VolumeType: 'gp3', Encrypted: true },
  ],
  userDataBase64: 'IyEvYmluL2Jhc2g=',
  elasticIp: { AllocationId: 'eipalloc-1', PublicIp: '13.0.0.1', InstanceId: 'i-app' },
  amiId: 'ami-antraal',
  now: NOW,
  ...overrides,
});

describe('buildEc2Manifest (CLAUDE.md §8)', () => {
  it('captures everything needed to relaunch', () => {
    const m = buildEc2Manifest(input());
    expect(m).toMatchObject({
      kind: 'ec2-instance',
      projectId: 'demo',
      resourceId: 'i-app',
      amiId: 'ami-antraal',
      originalImageId: 'ami-original',
      instanceType: 't3.micro',
      subnetId: 'subnet-1',
      vpcId: 'vpc-1',
      availabilityZone: 'ap-south-1a',
      securityGroupIds: ['sg-web'],
      iamInstanceProfileArn: 'arn:aws:iam::123456789012:instance-profile/demo',
      keyName: 'demo-key',
      userDataBase64: 'IyEvYmluL2Jhc2g=',
      elasticIp: { allocationId: 'eipalloc-1', publicIp: '13.0.0.1' },
      hadPublicIp: true,
      capturedAt: NOW,
    });
    expect(m.tags).toEqual({ Name: 'demo-app', 'aws:cloudformation:stack-name': 'DemoStack' });
    expect(m.blockDeviceMappings).toEqual([
      { deviceName: '/dev/xvda', volumeId: 'vol-root', sizeGiB: 8, volumeType: 'gp3', deleteOnTermination: true, encrypted: false, iops: 3000, throughput: 125 },
      { deviceName: '/dev/sdf', volumeId: 'vol-data', sizeGiB: 2, volumeType: 'gp3', deleteOnTermination: false, encrypted: true, iops: null, throughput: null },
    ]);
  });

  it('optional fields become null', () => {
    const i = instance();
    delete i.IamInstanceProfile;
    delete i.KeyName;
    delete i.PublicIpAddress;
    const m = buildEc2Manifest(input({ instance: i, userDataBase64: undefined, elasticIp: null }));
    expect(m).toMatchObject({ iamInstanceProfileArn: null, keyName: null, userDataBase64: null, elasticIp: null, hadPublicIp: false });
  });

  it('an Elastic IP alone means the instance needs a public IP on wake', () => {
    const i = instance();
    delete i.PublicIpAddress;
    expect(buildEc2Manifest(input({ instance: i })).hadPublicIp).toBe(true);
  });

  it('refuses to build an incomplete manifest (so nothing gets terminated)', () => {
    expect(() => buildEc2Manifest(input({ amiId: '' }))).toThrow(ManifestError);
    expect(() => buildEc2Manifest(input({ instance: { ...instance(), SubnetId: undefined } }))).toThrow(/SubnetId/);
    expect(() => buildEc2Manifest(input({ instance: { ...instance(), SecurityGroups: [] } }))).toThrow(/security groups/);
    expect(() => buildEc2Manifest(input({ volumes: [] }))).toThrow(/vol-root/);
    expect(() => buildEc2Manifest(input({ instance: { ...instance(), RootDeviceType: 'instance-store' } }))).toThrow(/instance-store/);
  });
});

describe('volumesToDeleteWithInstance', () => {
  it('lists attached volumes that would survive termination', () => {
    expect(volumesToDeleteWithInstance(buildEc2Manifest(input())).map((b) => b.deviceName)).toEqual(['/dev/sdf']);
  });
});

describe('buildRunInstancesInput (wake)', () => {
  it('relaunches from the AMI with the same config and a public IP', () => {
    const r = buildRunInstancesInput(buildEc2Manifest(input()));
    expect(r).toMatchObject({
      ImageId: 'ami-antraal',
      InstanceType: 't3.micro',
      MinCount: 1,
      MaxCount: 1,
      NetworkInterfaces: [{ DeviceIndex: 0, SubnetId: 'subnet-1', Groups: ['sg-web'], AssociatePublicIpAddress: true }],
      IamInstanceProfile: { Arn: 'arn:aws:iam::123456789012:instance-profile/demo' },
      KeyName: 'demo-key',
      UserData: 'IyEvYmluL2Jhc2g=',
    });
    // Subnet and groups must not also be at the top level when NetworkInterfaces is used.
    expect(r).not.toHaveProperty('SubnetId');
    expect(r).not.toHaveProperty('SecurityGroupIds');
  });

  it('re-applies tags without reserved aws: tags, plus antraal:managed and project', () => {
    const r = buildRunInstancesInput(buildEc2Manifest(input()));
    const tags = r.TagSpecifications![0]!.Tags!;
    expect(tags).toContainEqual({ Key: 'Name', Value: 'demo-app' });
    expect(tags).toContainEqual({ Key: 'antraal:managed', Value: 'true' });
    expect(tags).toContainEqual({ Key: 'antraal:project', Value: 'demo' });
    expect(tags.some((t) => t.Key!.startsWith('aws:'))).toBe(false);
    expect(r.TagSpecifications!.map((s) => s.ResourceType)).toEqual(['instance', 'volume']);
  });

  it('private instances keep subnet and groups at the top level and omit empty fields', () => {
    const i = instance();
    delete i.PublicIpAddress;
    delete i.KeyName;
    delete i.IamInstanceProfile;
    const r = buildRunInstancesInput(buildEc2Manifest(input({ instance: i, elasticIp: null, userDataBase64: null })));
    expect(r).toMatchObject({ SubnetId: 'subnet-1', SecurityGroupIds: ['sg-web'] });
    expect(r).not.toHaveProperty('NetworkInterfaces');
    expect(r).not.toHaveProperty('KeyName');
    expect(r).not.toHaveProperty('IamInstanceProfile');
    expect(r).not.toHaveProperty('UserData');
  });
});

describe('EBS and EIP manifests', () => {
  it('builds an EBS manifest for an unattached volume', () => {
    const m = buildEbsManifest({
      projectId: 'demo',
      volume: { VolumeId: 'vol-orphan', Size: 1, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', Tags: [{ Key: 'Name', Value: 'leftover' }] },
      snapshotId: 'snap-1',
      now: NOW,
    });
    expect(m).toMatchObject({ kind: 'ebs-volume', resourceId: 'vol-orphan', snapshotId: 'snap-1', sizeGiB: 1, encrypted: false, kmsKeyId: null, tags: { Name: 'leftover' } });
    expect(() => buildEbsManifest({ projectId: 'demo', volume: { VolumeId: 'v' }, snapshotId: 'snap-1', now: NOW })).toThrow(ManifestError);
  });

  it('builds an EIP manifest', () => {
    const m = buildEipManifest({ projectId: 'demo', address: { AllocationId: 'eipalloc-1', PublicIp: '13.0.0.1', InstanceId: 'i-app' }, now: NOW });
    expect(m).toMatchObject({ kind: 'elastic-ip', resourceId: 'eipalloc-1', publicIp: '13.0.0.1', associatedInstanceId: 'i-app' });
  });
});

describe('toManifestRecord and manifestS3Key', () => {
  it('restore points start pending; EIP has none', () => {
    const ec2 = toManifestRecord(buildEc2Manifest(input()), NOW);
    expect(ec2).toMatchObject({ restorePointId: 'ami-antraal', restorePointState: 'pending', s3Key: 'manifests/demo/i-app.json' });
    const eip = toManifestRecord(buildEipManifest({ projectId: 'demo', address: { AllocationId: 'eipalloc-1', PublicIp: '1.2.3.4' }, now: NOW }), NOW);
    expect(eip).toMatchObject({ restorePointId: null, restorePointState: 'none' });
  });

  it('escapes IDs in S3 keys', () => {
    expect(manifestS3Key('my project', 'arn:aws:x/y')).toBe('manifests/my%20project/arn%3Aaws%3Ax%2Fy.json');
  });
});

describe('buildRunInstancesInput SDK compatibility', () => {
  it('is accepted by RunInstancesCommand without a cast', async () => {
    const { RunInstancesCommand } = await import('@aws-sdk/client-ec2');
    const { buildRunInstancesInput: build } = await import("./manifest");
    const runInput = build(buildEc2Manifest(input()));
    const cmd = new RunInstancesCommand(runInput); // compile-time check is the real test
    expect(cmd.input.InstanceType).toBe('t3.micro');
  });
});
