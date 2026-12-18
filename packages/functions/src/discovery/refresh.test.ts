import { DescribeAddressesCommand, DescribeInstancesCommand, DescribeVolumesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetResourcesCommand, ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { demoProject } from '../../../core/src/testFixtures';
import { refreshResources } from './refresh';

const ec2 = mockClient(EC2Client);
const tagging = mockClient(ResourceGroupsTaggingAPIClient);

const instance = (id: string, volumeId: string) => ({
  InstanceId: id,
  InstanceType: 't3.micro' as const,
  State: { Name: 'running' as const },
  Placement: { AvailabilityZone: 'ap-south-1a' },
  RootDeviceType: 'ebs' as const,
  Tags: [{ Key: 'antraal:project', Value: 'demo' }],
  BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeId: volumeId, DeleteOnTermination: true } }],
});

beforeEach(() => {
  ec2.reset();
  tagging.reset();
  tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: [] });
  ec2.on(DescribeAddressesCommand).resolves({ Addresses: [] });
});

const refresh = () =>
  refreshResources(
    'demo',
    demoProject(),
    { ec2: new EC2Client({ region: 'ap-south-1' }), tagging: new ResourceGroupsTaggingAPIClient({ region: 'ap-south-1' }) },
    { region: 'ap-south-1', accountId: '111122223333' },
  );

describe('refreshResources', () => {
  it('after a wake: swaps in the new instance and its volume, drops what is gone, keeps the rest', async () => {
    // AWS: the old instance, its volume, the orphan volume and the Elastic IP no longer exist.
    ec2.on(DescribeInstancesCommand).callsFake((input: { Filters?: Array<{ Name: string; Values: string[] }>; InstanceIds?: string[] }) => {
      const f = input.Filters?.[0];
      const hit = f?.Name === 'tag:antraal:project' || f?.Values.includes('i-new') || input.InstanceIds?.includes('i-new');
      return { Reservations: hit ? [{ Instances: [instance('i-new', 'vol-new')] }] : [] };
    });
    ec2.on(DescribeVolumesCommand).callsFake((input: { Filters: Array<{ Values: string[] }> }) => ({
      Volumes: input.Filters[0]!.Values.includes('vol-new')
        ? [{ VolumeId: 'vol-new', Size: 8, VolumeType: 'gp3', AvailabilityZone: 'ap-south-1a', Attachments: [{ InstanceId: 'i-new', DeleteOnTermination: true }] }]
        : [],
    }));
    const res = await refresh();
    expect(res.map((r) => r.resourceId).sort()).toEqual(['i-new', 'notes-fn', 'notes-table', 'vol-new']);
    expect(res.every((r) => r.projectId === 'demo')).toBe(true);
  });

  it('fails instead of returning old data when AWS cannot be read', async () => {
    ec2.on(DescribeInstancesCommand).rejects(new Error('Throttled'));
    await expect(refresh()).rejects.toThrow('Throttled');
  });
});
