import { CloudFormationClient, DescribeStacksCommand, ListStackResourcesCommand } from '@aws-sdk/client-cloudformation';
import { CloudTrailClient, LookupEventsCommand } from '@aws-sdk/client-cloudtrail';
import { DescribeAddressesCommand, DescribeInstancesCommand, DescribeVolumesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetResourcesCommand, ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { DiscoveryError, discover, validateTimeWindow, type DiscoveryClients } from './discover';
import { handleDiscovery } from './handler';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';

const ACCOUNT = '123456789012';
const REGION = 'ap-south-1';
const NOW = new Date('2026-12-18T06:00:00Z');
const opts = { region: REGION, accountId: ACCOUNT, now: NOW };

const cfn = mockClient(CloudFormationClient);
const tagging = mockClient(ResourceGroupsTaggingAPIClient);
const cloudtrail = mockClient(CloudTrailClient);
const ec2 = mockClient(EC2Client);

const clients = (): DiscoveryClients => ({
  cfn: new CloudFormationClient({ region: REGION }),
  tagging: new ResourceGroupsTaggingAPIClient({ region: REGION }),
  cloudtrail: new CloudTrailClient({ region: REGION }),
  ec2: new EC2Client({ region: REGION }),
});

/** The demo student project (CLAUDE.md §12) as AWS would describe it. */
function mockDemoEc2() {
  ec2.on(DescribeInstancesCommand).resolves({
    Reservations: [
      {
        Instances: [
          {
            InstanceId: 'i-app',
            InstanceType: 't3.micro',
            State: { Name: 'running' },
            Placement: { AvailabilityZone: 'ap-south-1a' },
            RootDeviceType: 'ebs',
            PublicIpAddress: '13.0.0.1',
            Tags: [{ Key: 'Name', Value: 'demo-app' }],
            BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root', DeleteOnTermination: true } }],
          },
        ],
      },
    ],
  });
  ec2.on(DescribeVolumesCommand).callsFake((input: { Filters: Array<{ Values: string[] }> }) => {
    const all = [
      { VolumeId: 'vol-root', Size: 8, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', Attachments: [{ InstanceId: 'i-app', DeleteOnTermination: true }] },
      { VolumeId: 'vol-orphan', Size: 1, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', Attachments: [] },
    ];
    const wanted = input.Filters[0]!.Values;
    return { Volumes: all.filter((v) => wanted.includes(v.VolumeId)) };
  });
  ec2.on(DescribeAddressesCommand).callsFake((input: { Filters: Array<{ Name: string; Values: string[] }> }) => {
    const addr = { AllocationId: 'eipalloc-1', PublicIp: '13.0.0.1', InstanceId: 'i-app' };
    const f = input.Filters[0]!;
    const match =
      (f.Name === 'allocation-id' && f.Values.includes(addr.AllocationId)) ||
      (f.Name === 'public-ip' && f.Values.includes(addr.PublicIp)) ||
      (f.Name === 'instance-id' && f.Values.includes(addr.InstanceId));
    return { Addresses: match ? [addr] : [] };
  });
}

beforeEach(() => {
  cfn.reset();
  tagging.reset();
  cloudtrail.reset();
  ec2.reset();
  tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: [] });
  ec2.on(DescribeInstancesCommand).resolves({ Reservations: [] });
  ec2.on(DescribeVolumesCommand).resolves({ Volumes: [] });
  ec2.on(DescribeAddressesCommand).resolves({ Addresses: [] });
  cloudtrail.on(LookupEventsCommand).resolves({ Events: [] });
});

describe('discover from a stack', () => {
  beforeEach(() => {
    cfn.on(DescribeStacksCommand).resolves({ Stacks: [{ StackName: 'DemoStack', CreationTime: NOW, StackStatus: 'CREATE_COMPLETE', Tags: [] }] });
    cfn.on(ListStackResourcesCommand).resolves({
      StackResourceSummaries: [
        { ResourceType: 'AWS::EC2::Instance', PhysicalResourceId: 'i-app', LogicalResourceId: 'App', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::EC2::EIP', PhysicalResourceId: '13.0.0.1', LogicalResourceId: 'Ip', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::EC2::Volume', PhysicalResourceId: 'vol-orphan', LogicalResourceId: 'Extra', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::DynamoDB::Table', PhysicalResourceId: 'notes', LogicalResourceId: 'Table', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::Lambda::Function', PhysicalResourceId: 'notes-fn', LogicalResourceId: 'Fn', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::IAM::Role', PhysicalResourceId: 'role', LogicalResourceId: 'Role', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::EC2::SecurityGroup', PhysicalResourceId: 'sg-1', LogicalResourceId: 'Sg', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::SQS::Queue', PhysicalResourceId: 'https://sqs/queue', LogicalResourceId: 'Q', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
        { ResourceType: 'AWS::S3::Bucket', PhysicalResourceId: 'old-bucket', LogicalResourceId: 'B', ResourceStatus: 'DELETE_COMPLETE', LastUpdatedTimestamp: NOW },
      ],
    });
    mockDemoEc2();
  });

  it('finds the demo project, including the attached root volume and EIP', async () => {
    const r = await discover([{ mode: 'stack', stackName: 'DemoStack' }], clients(), opts);
    const ids = r.resources.map((x) => `${x.type}:${x.resourceId}`);
    expect(ids).toEqual([
      'ebs-volume:vol-orphan',
      'ebs-volume:vol-root',
      'ec2-instance:i-app',
      'elastic-ip:eipalloc-1',
      'dynamodb-table:notes',
      'lambda-function:notes-fn',
      'unsupported:https://sqs/queue',
    ]);
    expect(r.resources.every((x) => x.discoveredVia === 'stack')).toBe(true);
  });

  it('fills EC2 details from Describe calls', async () => {
    const r = await discover([{ mode: 'stack', stackName: 'DemoStack' }], clients(), opts);
    const inst = r.resources.find((x) => x.resourceId === 'i-app')!;
    expect(inst).toMatchObject({
      name: 'demo-app',
      category: 'supported',
      supported: true,
      arn: `arn:aws:ec2:${REGION}:${ACCOUNT}:instance/i-app`,
      details: { kind: 'ec2-instance', instanceType: 't3.micro', state: 'running', attachedVolumeIds: ['vol-root'], rootDeviceType: 'ebs', publicIp: '13.0.0.1' },
    });
    expect(r.resources.find((x) => x.resourceId === 'vol-root')!.details).toMatchObject({ attachedInstanceId: 'i-app', deleteOnTermination: true, sizeGiB: 8 });
    expect(r.resources.find((x) => x.resourceId === 'vol-orphan')!.details).toMatchObject({ attachedInstanceId: null, deleteOnTermination: null });
    expect(r.resources.find((x) => x.type === 'elastic-ip')!.details).toMatchObject({ allocationId: 'eipalloc-1', associatedInstanceId: 'i-app' });
  });

  it('counts skipped config resources and does not guess prices', async () => {
    const r = await discover([{ mode: 'stack', stackName: 'DemoStack' }], clients(), opts);
    expect(r.warnings.some((w) => w.startsWith('2 configuration resource(s)'))).toBe(true);
    // Priced from the real table; near-zero types are 0; a type without a price stays unknown.
    expect(r.resources.find((x) => x.resourceId === 'i-app')!.estMonthlyCost).toBeGreaterThan(0);
    expect(r.resources.find((x) => x.awsType === 'AWS::SQS::Queue')!.estMonthlyCost).toBeNull();
    expect(r.resources.find((x) => x.resourceId === 'notes')!.estMonthlyCost).toBe(0);
  });

  it('only makes read-only calls', async () => {
    await discover([{ mode: 'stack', stackName: 'DemoStack' }], clients(), opts);
    const names = [...cfn.calls(), ...tagging.calls(), ...cloudtrail.calls(), ...ec2.calls()].map(
      (c) => (c.args[0] as object).constructor.name,
    );
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(n).toMatch(/^(Describe|List|Get|Lookup)/);
  });

  it('follows nested stacks', async () => {
    cfn.on(ListStackResourcesCommand, { StackName: 'DemoStack' }).resolves({
      StackResourceSummaries: [
        { ResourceType: 'AWS::CloudFormation::Stack', PhysicalResourceId: 'arn:nested', LogicalResourceId: 'N', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
      ],
    });
    cfn.on(ListStackResourcesCommand, { StackName: 'arn:nested' }).resolves({
      StackResourceSummaries: [
        { ResourceType: 'AWS::EC2::Instance', PhysicalResourceId: 'i-app', LogicalResourceId: 'App', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: NOW },
      ],
    });
    const res = await discover([{ mode: 'stack', stackName: 'DemoStack' }], clients(), opts);
    expect(res.resources.map((r) => r.resourceId)).toContain('i-app');
  });

  it('records when an Elastic IP is used by something other than an instance', async () => {
    ec2.on(DescribeAddressesCommand).resolves({
      Addresses: [{ AllocationId: 'eipalloc-1', PublicIp: '13.0.0.1', AssociationId: 'assoc-1', NetworkInterfaceId: 'eni-nat' }],
    });
    const res = await discover([{ mode: 'stack', stackName: 'DemoStack' }], clients(), opts);
    expect(res.resources.find((r) => r.type === 'elastic-ip')!.details).toMatchObject({ associatedInstanceId: null, inUseBy: 'eni-nat' });
  });

  it('skips an Antraal stack entirely (safety rule 4)', async () => {
    cfn.on(DescribeStacksCommand).resolves({
      Stacks: [{ StackName: 'AntraalCore', CreationTime: NOW, StackStatus: 'CREATE_COMPLETE', Tags: [{ Key: 'antraal:system', Value: 'true' }] }],
    });
    const r = await discover([{ mode: 'stack', stackName: 'AntraalCore' }], clients(), opts);
    expect(r.resources).toEqual([]);
    expect(r.skippedSystemResourceCount).toBe(8);
  });

  it('drops individual resources tagged antraal:system', async () => {
    tagging.on(GetResourcesCommand).resolves({
      ResourceTagMappingList: [
        { ResourceARN: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:notes-fn`, Tags: [{ Key: 'antraal:system', Value: 'true' }] },
      ],
    });
    const r = await discover([{ mode: 'stack', stackName: 'DemoStack' }], clients(), opts);
    expect(r.resources.map((x) => x.resourceId)).not.toContain('notes-fn');
    expect(r.skippedSystemResourceCount).toBe(1);
  });

  it('reports a missing stack as a request error', async () => {
    cfn.on(DescribeStacksCommand).rejects(Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' }));
    await expect(discover([{ mode: 'stack', stackName: 'Nope' }], clients(), opts)).rejects.toBeInstanceOf(DiscoveryError);
  });
});

describe('discover from tags', () => {
  it('finds tagged resources and uses their tags', async () => {
    tagging.on(GetResourcesCommand).resolves({
      ResourceTagMappingList: [
        { ResourceARN: `arn:aws:ec2:${REGION}:${ACCOUNT}:instance/i-app`, Tags: [{ Key: 'project', Value: 'hack' }] },
        { ResourceARN: `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/notes`, Tags: [{ Key: 'project', Value: 'hack' }] },
      ],
    });
    mockDemoEc2();
    const r = await discover([{ mode: 'tag', tagKey: 'project', tagValue: 'hack' }], clients(), opts);
    expect(r.resources.map((x) => x.resourceId).sort()).toEqual(['eipalloc-1', 'i-app', 'notes', 'vol-root']);
    expect(r.resources.find((x) => x.resourceId === 'notes')!.tags).toEqual({ project: 'hack' });
    // Attached volume and EIP come along with the instance, credited to the same source.
    expect(r.resources.find((x) => x.resourceId === 'vol-root')!.discoveredVia).toBe('tag');
  });
});

describe('discover from a CloudTrail time window', () => {
  it('finds resources created in the window and skips failed calls', async () => {
    cloudtrail.on(LookupEventsCommand).callsFake((input: { LookupAttributes: Array<{ AttributeValue: string }> }) => {
      const name = input.LookupAttributes[0]!.AttributeValue;
      if (name === 'RunInstances') {
        return {
          Events: [
            { EventName: 'RunInstances', CloudTrailEvent: '{}', Resources: [{ ResourceType: 'AWS::EC2::Instance', ResourceName: 'i-app' }, { ResourceType: 'AWS::EC2::SecurityGroup', ResourceName: 'sg-1' }] },
            { EventName: 'RunInstances', CloudTrailEvent: '{"errorCode":"UnauthorizedOperation"}', Resources: [{ ResourceType: 'AWS::EC2::Instance', ResourceName: 'i-failed' }] },
          ],
        };
      }
      if (name === 'AllocateAddress') {
        return { Events: [{ EventName: 'AllocateAddress', CloudTrailEvent: '{"responseElements":{"allocationId":"eipalloc-1"}}' }] };
      }
      if (name === 'CreateFunction20150331') {
        return { Events: [{ EventName: name, CloudTrailEvent: '{}', Resources: [{ ResourceType: 'AWS::Lambda::Function', ResourceName: 'notes-fn' }] }] };
      }
      return { Events: [] };
    });
    mockDemoEc2();
    const r = await discover(
      [{ mode: 'cloudtrail', startTime: '2026-12-17T02:30:00Z', endTime: '2026-12-18T06:00:00Z' }],
      clients(),
      opts,
    );
    expect(r.resources.map((x) => x.resourceId).sort()).toEqual(['eipalloc-1', 'i-app', 'notes-fn', 'vol-root']);
    expect(r.resources.find((x) => x.resourceId === 'eipalloc-1')!.discoveredVia).toBe('cloudtrail');
    // DescribeInstances is filtered by ID, so i-failed was never asked for.
    const asked = ec2.commandCalls(DescribeInstancesCommand).flatMap((c) => c.args[0].input.Filters![0]!.Values!);
    expect(asked).toEqual(['i-app']);
  });

  it('leaves out terminated instances with a warning', async () => {
    cloudtrail.on(LookupEventsCommand).callsFake((input: { LookupAttributes: Array<{ AttributeValue: string }> }) =>
      input.LookupAttributes[0]!.AttributeValue === 'RunInstances'
        ? { Events: [{ CloudTrailEvent: '{}', Resources: [{ ResourceType: 'AWS::EC2::Instance', ResourceName: 'i-old' }] }] }
        : { Events: [] },
    );
    ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [{ InstanceId: 'i-old', State: { Name: 'terminated' } }] }] });
    const r = await discover([{ mode: 'cloudtrail', startTime: '2026-12-17T00:00:00Z', endTime: '2026-12-18T00:00:00Z' }], clients(), opts);
    expect(r.resources).toEqual([]);
    expect(r.warnings.some((w) => w.includes('no longer exist'))).toBe(true);
  });

  it('validates the time window', () => {
    expect(() => validateTimeWindow('bad', '2026-12-18T00:00:00Z', NOW)).toThrow(DiscoveryError);
    expect(() => validateTimeWindow('2026-12-18T00:00:00Z', '2026-12-17T00:00:00Z', NOW)).toThrow(/before/);
    expect(() => validateTimeWindow('2026-08-01T00:00:00Z', '2026-12-17T00:00:00Z', NOW)).toThrow(/90 days/);
    expect(validateTimeWindow('2026-12-17T00:00:00Z', '2026-12-18T00:00:00Z', NOW).start.toISOString()).toBe('2026-12-17T00:00:00.000Z');
  });
});

describe('handleDiscovery (HTTP)', () => {
  const ctx = { invokedFunctionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:discovery` };
  const event = (body: unknown) => ({ body: typeof body === 'string' ? body : JSON.stringify(body), isBase64Encoded: false }) as APIGatewayProxyEventV2;

  it('returns 400 for bad requests', async () => {
    for (const body of ['not json', {}, { sources: [] }, { sources: [{ mode: 'magic' }] }, { sources: [{ mode: 'stack', stackName: '' }] }]) {
      const res = await handleDiscovery(event(body), ctx, { clients: clients(), now: NOW });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body!).error.code).toBe('bad-request');
    }
  });

  it('returns 400 for a bad time window and 200 with results otherwise', async () => {
    const bad = await handleDiscovery(event({ sources: [{ mode: 'cloudtrail', startTime: '2026-01-01T00:00:00Z', endTime: '2026-12-18T00:00:00Z' }] }), ctx, { clients: clients(), now: NOW });
    expect(bad.statusCode).toBe(400);

    tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: [{ ResourceARN: `arn:aws:s3:::site`, Tags: [{ Key: 'p', Value: 'x' }] }] });
    const ok = await handleDiscovery(event({ sources: [{ mode: 'tag', tagKey: 'p', tagValue: 'x' }] }), ctx, { clients: clients(), now: NOW });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body!).resources[0]).toMatchObject({ type: 's3-bucket', resourceId: 'site', category: 'near-zero' });
  });

  it('returns 500 without leaking AWS errors', async () => {
    tagging.on(GetResourcesCommand).rejects(new Error('AccessDenied: secret detail'));
    const res = await handleDiscovery(event({ sources: [{ mode: 'tag', tagKey: 'p', tagValue: 'x' }] }), ctx, { clients: clients(), now: NOW });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret detail');
  });
});
