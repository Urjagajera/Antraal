import type { RunInstancesCommandInput, _InstanceType } from '@aws-sdk/client-ec2';
import { MANAGED_TAG_KEY, MANAGED_TAG_VALUE, PROJECT_TAG_KEY } from './constants';
import { tagsToMap } from './resources';
import type { BlockDeviceManifest, Ec2Manifest, EbsManifest, EipManifest, ManifestRecord } from './types';

/**
 * Manifest builders (CLAUDE.md §8): capture everything needed to bring a resource back
 * BEFORE it is terminated or deleted.
 *
 * Inputs use the AWS SDK v3 field names (DescribeInstances, DescribeVolumes, DescribeAddresses,
 * DescribeInstanceAttribute) but only the fields we need, so this file has no SDK dependency.
 * The sleep workflow passes the SDK responses straight in.
 */

type SdkTag = { Key?: string | undefined; Value?: string | undefined };

/** Subset of EC2 `Instance` from DescribeInstances. */
export interface SdkInstance {
  InstanceId?: string | undefined;
  ImageId?: string | undefined;
  InstanceType?: string | undefined;
  SubnetId?: string | undefined;
  VpcId?: string | undefined;
  Placement?: { AvailabilityZone?: string | undefined } | undefined;
  SecurityGroups?: Array<{ GroupId?: string | undefined }> | undefined;
  IamInstanceProfile?: { Arn?: string | undefined } | undefined;
  KeyName?: string | undefined;
  PublicIpAddress?: string | undefined;
  RootDeviceType?: string | undefined;
  Tags?: SdkTag[] | undefined;
  BlockDeviceMappings?:
    | Array<{
        DeviceName?: string | undefined;
        Ebs?: { VolumeId?: string | undefined; DeleteOnTermination?: boolean | undefined } | undefined;
      }>
    | undefined;
}

/** Subset of EC2 `Volume` from DescribeVolumes. */
export interface SdkVolume {
  VolumeId?: string | undefined;
  Size?: number | undefined;
  VolumeType?: string | undefined;
  AvailabilityZone?: string | undefined;
  Encrypted?: boolean | undefined;
  KmsKeyId?: string | undefined;
  Iops?: number | undefined;
  Throughput?: number | undefined;
  Tags?: SdkTag[] | undefined;
}

/** Subset of EC2 `Address` from DescribeAddresses. */
export interface SdkAddress {
  AllocationId?: string | undefined;
  PublicIp?: string | undefined;
  InstanceId?: string | undefined;
  Tags?: SdkTag[] | undefined;
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

function required<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null || value === '') {
    throw new ManifestError(`Cannot build manifest: ${what} is missing.`);
  }
  return value;
}

export interface BuildEc2ManifestInput {
  projectId: string;
  instance: SdkInstance;
  /** Every volume attached to the instance, from DescribeVolumes. */
  volumes: SdkVolume[];
  /** `UserData.Value` from DescribeInstanceAttribute (already base64), or null/undefined if none. */
  userDataBase64: string | null | undefined;
  /** Elastic IP associated with the instance, if any (from DescribeAddresses). */
  elasticIp: SdkAddress | null | undefined;
  /** AMI created by Antraal (CreateImage). */
  amiId: string;
  now: string;
}

/**
 * Builds the EC2 manifest. Throws ManifestError if anything needed to relaunch is missing,
 * so the workflow aborts that resource instead of terminating it (safety rule 2).
 */
export function buildEc2Manifest(input: BuildEc2ManifestInput): Ec2Manifest {
  const i = input.instance;
  const instanceId = required(i.InstanceId, 'InstanceId');
  if (i.RootDeviceType && i.RootDeviceType !== 'ebs') {
    throw new ManifestError(`${instanceId} has an ${i.RootDeviceType} root volume; it cannot be restored from an AMI.`);
  }

  const volumesById = new Map(input.volumes.map((v) => [v.VolumeId, v] as const));
  const blockDeviceMappings: BlockDeviceManifest[] = (i.BlockDeviceMappings ?? []).map((m) => {
    const volumeId = required(m.Ebs?.VolumeId, `volume ID for ${m.DeviceName ?? 'a device'}`);
    const v = volumesById.get(volumeId);
    if (!v) throw new ManifestError(`Volume ${volumeId} attached to ${instanceId} was not described.`);
    return {
      deviceName: required(m.DeviceName, `device name for ${volumeId}`),
      volumeId,
      sizeGiB: required(v.Size, `size of ${volumeId}`),
      volumeType: required(v.VolumeType, `type of ${volumeId}`),
      deleteOnTermination: m.Ebs?.DeleteOnTermination ?? false,
      encrypted: v.Encrypted ?? false,
      iops: v.Iops ?? null,
      throughput: v.Throughput ?? null,
    };
  });

  const securityGroupIds = (i.SecurityGroups ?? []).map((g) => required(g.GroupId, 'security group ID'));
  if (securityGroupIds.length === 0) {
    throw new ManifestError(`${instanceId} has no security groups recorded.`);
  }

  const eip = input.elasticIp;
  return {
    kind: 'ec2-instance',
    projectId: input.projectId,
    resourceId: instanceId,
    amiId: required(input.amiId, 'AMI ID'),
    originalImageId: required(i.ImageId, 'ImageId'),
    instanceType: required(i.InstanceType, 'InstanceType'),
    subnetId: required(i.SubnetId, 'SubnetId'),
    vpcId: required(i.VpcId, 'VpcId'),
    availabilityZone: required(i.Placement?.AvailabilityZone, 'AvailabilityZone'),
    securityGroupIds,
    iamInstanceProfileArn: i.IamInstanceProfile?.Arn ?? null,
    keyName: i.KeyName ?? null,
    userDataBase64: input.userDataBase64 || null,
    tags: tagsToMap(i.Tags),
    blockDeviceMappings,
    elasticIp:
      eip && eip.AllocationId && eip.PublicIp
        ? { allocationId: eip.AllocationId, publicIp: eip.PublicIp }
        : null,
    // An instance with an Elastic IP is reachable from the internet; on wake it needs an
    // auto-assigned public IP instead, because the EIP is released.
    hadPublicIp: Boolean(i.PublicIpAddress) || Boolean(eip?.PublicIp),
    capturedAt: input.now,
  };
}

/** Manifest for an unattached EBS volume, after its snapshot was created. */
export function buildEbsManifest(input: {
  projectId: string;
  volume: SdkVolume;
  snapshotId: string;
  now: string;
}): EbsManifest {
  const v = input.volume;
  const volumeId = required(v.VolumeId, 'VolumeId');
  return {
    kind: 'ebs-volume',
    projectId: input.projectId,
    resourceId: volumeId,
    snapshotId: required(input.snapshotId, 'snapshot ID'),
    sizeGiB: required(v.Size, `size of ${volumeId}`),
    volumeType: required(v.VolumeType, `type of ${volumeId}`),
    availabilityZone: required(v.AvailabilityZone, `availability zone of ${volumeId}`),
    encrypted: v.Encrypted ?? false,
    kmsKeyId: v.KmsKeyId ?? null,
    iops: v.Iops ?? null,
    throughput: v.Throughput ?? null,
    tags: tagsToMap(v.Tags),
    capturedAt: input.now,
  };
}

/** Manifest for an Elastic IP, recorded before release (not re-allocated on wake). */
export function buildEipManifest(input: { projectId: string; address: SdkAddress; now: string }): EipManifest {
  const a = input.address;
  const allocationId = required(a.AllocationId, 'AllocationId');
  return {
    kind: 'elastic-ip',
    projectId: input.projectId,
    resourceId: allocationId,
    allocationId,
    publicIp: required(a.PublicIp, 'PublicIp'),
    associatedInstanceId: a.InstanceId ?? null,
    tags: tagsToMap(a.Tags),
    capturedAt: input.now,
  };
}

/** Where the full manifest JSON is stored in the Antraal S3 bucket. */
export function manifestS3Key(projectId: string, resourceId: string): string {
  return `manifests/${encodeURIComponent(projectId)}/${encodeURIComponent(resourceId)}.json`;
}

/**
 * The DynamoDB summary row for a manifest. Restore point starts 'pending' for AMIs and
 * snapshots; set it to 'available' only after the waiter confirms (safety rule 2).
 */
export function toManifestRecord(manifest: Ec2Manifest | EbsManifest | EipManifest, now: string): ManifestRecord {
  const restorePointId =
    manifest.kind === 'ec2-instance' ? manifest.amiId : manifest.kind === 'ebs-volume' ? manifest.snapshotId : null;
  return {
    projectId: manifest.projectId,
    resourceId: manifest.resourceId,
    kind: manifest.kind,
    restorePointId,
    restorePointState: restorePointId ? 'pending' : 'none',
    s3Key: manifestS3Key(manifest.projectId, manifest.resourceId),
    createdAt: now,
  };
}

/**
 * Volumes to switch to DeleteOnTermination=true (ModifyInstanceAttribute) after the AMI is
 * available and before terminate. They are saved in the AMI; without this they would survive
 * termination as orphaned volumes and keep costing money.
 */
export function volumesToDeleteWithInstance(manifest: Ec2Manifest): BlockDeviceManifest[] {
  return manifest.blockDeviceMappings.filter((b) => !b.deleteOnTermination);
}

/** Tags AWS reserves; they cannot be set on new resources. */
function isReservedTag(key: string): boolean {
  return key.toLowerCase().startsWith('aws:');
}

/**
 * RunInstances input to relaunch the instance on wake from its AMI with the same configuration.
 * Typed as the SDK's own RunInstancesCommandInput, so it can be passed straight to
 * `new RunInstancesCommand(...)` with no cast. Volumes come from the AMI's block device mappings.
 */
export function buildRunInstancesInput(manifest: Ec2Manifest): RunInstancesCommandInput {
  const tags = Object.entries({
    ...Object.fromEntries(Object.entries(manifest.tags).filter(([k]) => !isReservedTag(k))),
    [MANAGED_TAG_KEY]: MANAGED_TAG_VALUE,
    [PROJECT_TAG_KEY]: manifest.projectId,
  }).map(([Key, Value]) => ({ Key, Value }));

  // A public IP can only be requested through a network interface, and then the subnet and
  // security groups must be given there instead of at the top level.
  const network = manifest.hadPublicIp
    ? {
        NetworkInterfaces: [
          {
            DeviceIndex: 0,
            SubnetId: manifest.subnetId,
            Groups: manifest.securityGroupIds,
            AssociatePublicIpAddress: true,
          },
        ],
      }
    : { SubnetId: manifest.subnetId, SecurityGroupIds: manifest.securityGroupIds };

  return {
    ImageId: manifest.amiId,
    // Read from DescribeInstances on the original instance, so it is a valid AWS instance type.
    InstanceType: manifest.instanceType as _InstanceType,
    MinCount: 1,
    MaxCount: 1,
    ...network,
    ...(manifest.iamInstanceProfileArn ? { IamInstanceProfile: { Arn: manifest.iamInstanceProfileArn } } : {}),
    ...(manifest.keyName ? { KeyName: manifest.keyName } : {}),
    // SDK v3 sends UserData as given, so it must already be base64 (it is, from DescribeInstanceAttribute).
    ...(manifest.userDataBase64 ? { UserData: manifest.userDataBase64 } : {}),
    TagSpecifications: [
      { ResourceType: 'instance' as const, Tags: tags },
      { ResourceType: 'volume' as const, Tags: tags },
    ],
  };
}
