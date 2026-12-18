import {
  CloudFormationClient,
  DescribeStacksCommand,
  paginateListStackResources,
} from '@aws-sdk/client-cloudformation';
import { CloudTrailClient, paginateLookupEvents } from '@aws-sdk/client-cloudtrail';
import {
  DescribeAddressesCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  type Address,
  type Instance,
  type Volume,
} from '@aws-sdk/client-ec2';
import {
  GetResourcesCommand,
  ResourceGroupsTaggingAPIClient,
  paginateGetResources,
} from '@aws-sdk/client-resource-groups-tagging-api';
import {
  categoryOf,
  estimateMonthlyCost,
  isSystemResource,
  resourceTypeFromAwsType,
  tagsToMap,
  type DiscoveredVia,
  type DiscoveryResponse,
  type DiscoverySource,
  type Resource,
  type ResourceDetails,
} from '@antraal/core';
import { buildArn, parseArn } from './arn';

export type DiscoveredResource = Omit<Resource, 'projectId'>;

export interface DiscoveryClients {
  cfn: CloudFormationClient;
  tagging: ResourceGroupsTaggingAPIClient;
  cloudtrail: CloudTrailClient;
  ec2: EC2Client;
}

export interface DiscoverOptions {
  region: string;
  accountId: string;
  now: Date;
}

/** A problem with the request itself (bad stack name, bad time window): HTTP 400. */
export class DiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscoveryError';
  }
}

/** CloudTrail event history only goes back 90 days. */
export const CLOUDTRAIL_MAX_DAYS = 90;

/** Write events that create the resource types Antraal reports, and the types they create. */
export const CLOUDTRAIL_EVENTS: Record<string, string[]> = {
  RunInstances: ['AWS::EC2::Instance'],
  CreateVolume: ['AWS::EC2::Volume'],
  AllocateAddress: ['AWS::EC2::EIP'],
  CreateNatGateway: ['AWS::EC2::NatGateway'],
  CreateLoadBalancer: ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'AWS::ElasticLoadBalancing::LoadBalancer'],
  CreateDBInstance: ['AWS::RDS::DBInstance'],
  CreateFunction20150331: ['AWS::Lambda::Function'],
  CreateTable: ['AWS::DynamoDB::Table'],
  CreateBucket: ['AWS::S3::Bucket'],
};

/**
 * Stack resources that cost nothing and are only wiring/config (IAM, security groups,
 * VPC plumbing, API stages...). Not listed, only counted, to keep the review list readable.
 */
const CONFIG_TYPE_PREFIXES = [
  'AWS::CDK::',
  'AWS::CloudFormation::', // nested stacks are followed in fromStack
  'AWS::IAM::',
  'AWS::EC2::SecurityGroup',
  'AWS::EC2::VPC',
  'AWS::EC2::Subnet',
  'AWS::EC2::Route',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::EIPAssociation',
  'AWS::EC2::VolumeAttachment',
  'AWS::EC2::NetworkAcl',
  'AWS::EC2::KeyPair',
  'AWS::Lambda::Permission',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGateway::Resource',
  'AWS::ApiGateway::Method',
  'AWS::ApiGateway::Account',
  'AWS::ApiGatewayV2::Stage',
  'AWS::ApiGatewayV2::Route',
  'AWS::ApiGatewayV2::Integration',
  'AWS::S3::BucketPolicy',
];

export function isConfigType(awsType: string): boolean {
  return CONFIG_TYPE_PREFIXES.some((p) => awsType.startsWith(p));
}

export interface Candidate {
  awsType: string;
  /** Native ID; for stack EIPs this may be the public IP. */
  id: string;
  arn: string | null;
  via: DiscoveredVia;
  tags: Record<string, string> | null;
}

/**
 * Finds every resource of one project from stacks, tags and/or a CloudTrail time window,
 * describes the EC2 ones, drops Antraal's own resources (safety rule 4), and estimates cost.
 * Read-only: only Describe/List/Get/Lookup calls.
 */
export async function discover(
  sources: DiscoverySource[],
  clients: DiscoveryClients,
  opts: DiscoverOptions,
): Promise<DiscoveryResponse> {
  const warnings: string[] = [];
  let skippedSystem = 0;
  let skippedConfig = 0;
  const candidates = new Map<string, Candidate>();

  const add = (c: Candidate) => {
    const key = `${c.awsType}|${c.id}`;
    const existing = candidates.get(key);
    if (!existing) candidates.set(key, c);
    else if (!existing.tags && c.tags) existing.tags = c.tags;
  };

  // 1. Collect candidates from each source.
  for (const source of sources) {
    if (source.mode === 'stack') {
      const r = await fromStack(source.stackName, clients.cfn);
      skippedSystem += r.skippedSystem;
      skippedConfig += r.skippedConfig;
      r.candidates.forEach(add);
    } else if (source.mode === 'tag') {
      (await fromTag(source.tagKey, source.tagValue, clients.tagging)).forEach(add);
    } else {
      const r = await fromCloudTrail(source.startTime, source.endTime, clients.cloudtrail, opts.now);
      r.forEach(add);
    }
  }

  const { resources, gone } = await resolveCandidates(candidates, clients, opts);

  // 3. Safety rule 4: drop Antraal's own resources.
  const result = resources.filter((r) => {
    if (isSystemResource(r.tags)) {
      skippedSystem++;
      return false;
    }
    return true;
  });

  if (gone > 0) warnings.push(`${gone} resource(s) no longer exist (terminated or deleted) and were left out.`);
  if (skippedConfig > 0) {
    warnings.push(`${skippedConfig} configuration resource(s) (IAM, security groups, VPC wiring, API stages) were skipped: they cost nothing on their own.`);
  }
  if (result.length === 0) warnings.push('No resources were found for these sources.');

  const order = { supported: 0, 'warn-only': 1, 'near-zero': 2, unsupported: 3 } as const;
  result.sort((a, b) => order[a.category] - order[b.category] || a.type.localeCompare(b.type) || a.resourceId.localeCompare(b.resourceId));

  return { resources: result, skippedSystemResourceCount: skippedSystem, warnings };
}

/**
 * Reads the live state of candidates from AWS: instances with their attached volumes and
 * Elastic IPs, and tags for everything else. Also used to refresh a project before planning.
 */
export async function resolveCandidates(
  candidates: ReadonlyMap<string, Candidate>,
  clients: Pick<DiscoveryClients, 'ec2' | 'tagging'>,
  opts: Pick<DiscoverOptions, 'region' | 'accountId'>,
): Promise<{ resources: DiscoveredResource[]; gone: number }> {
  const all = [...candidates.values()];
  const byType = (t: string) => all.filter((c) => c.awsType === t);

  // EC2: describe instances, then their attached volumes and Elastic IPs (always included).
  const instances = await describeInstances(byType('AWS::EC2::Instance').map((c) => c.id), clients.ec2);
  const viaOf = (type: string, id: string) => candidates.get(`${type}|${id}`)?.via ?? 'manual';
  const resources: DiscoveredResource[] = [];
  let gone = 0;

  const liveInstances: Instance[] = [];
  for (const c of byType('AWS::EC2::Instance')) {
    const inst = instances.find((i) => i.InstanceId === c.id);
    const state = inst?.State?.Name;
    if (!inst || state === 'terminated' || state === 'shutting-down') {
      gone++;
      continue;
    }
    liveInstances.push(inst);
  }

  const attachedVolumeIds = liveInstances.flatMap((i) =>
    (i.BlockDeviceMappings ?? []).map((m) => m.Ebs?.VolumeId).filter((v): v is string => !!v),
  );
  const volumeIds = [...new Set([...byType('AWS::EC2::Volume').map((c) => c.id), ...attachedVolumeIds])];
  const volumes = await describeVolumes(volumeIds, clients.ec2);

  const eipCandidates = byType('AWS::EC2::EIP');
  const addresses = await describeAddresses(
    {
      allocationIds: eipCandidates.filter((c) => c.id.startsWith('eipalloc-')).map((c) => c.id),
      publicIps: eipCandidates.filter((c) => !c.id.startsWith('eipalloc-')).map((c) => c.id),
      instanceIds: liveInstances.map((i) => i.InstanceId!).filter(Boolean),
    },
    clients.ec2,
  );

  for (const inst of liveInstances) {
    const id = inst.InstanceId!;
    resources.push(
      toResource({
        awsType: 'AWS::EC2::Instance',
        resourceId: id,
        arn: `arn:aws:ec2:${opts.region}:${opts.accountId}:instance/${id}`,
        via: viaOf('AWS::EC2::Instance', id),
        tags: tagsToMap(inst.Tags),
        region: opts.region,
        details: {
          kind: 'ec2-instance',
          instanceType: inst.InstanceType ?? 'unknown',
          state: inst.State?.Name ?? 'unknown',
          availabilityZone: inst.Placement?.AvailabilityZone ?? 'unknown',
          attachedVolumeIds: (inst.BlockDeviceMappings ?? []).map((m) => m.Ebs?.VolumeId).filter((v): v is string => !!v),
          rootDeviceType: inst.RootDeviceType === 'instance-store' ? 'instance-store' : 'ebs',
          publicIp: inst.PublicIpAddress ?? null,
        },
      }),
    );
  }

  const parentVia = (v: Volume): DiscoveredVia => {
    const attachedTo = v.Attachments?.[0]?.InstanceId;
    return candidates.get(`AWS::EC2::Volume|${v.VolumeId}`)?.via ?? (attachedTo ? viaOf('AWS::EC2::Instance', attachedTo) : 'manual');
  };
  for (const id of volumeIds) {
    const v = volumes.find((x) => x.VolumeId === id);
    if (!v) {
      gone++;
      continue;
    }
    const attachment = v.Attachments?.[0];
    resources.push(
      toResource({
        awsType: 'AWS::EC2::Volume',
        resourceId: id,
        arn: `arn:aws:ec2:${opts.region}:${opts.accountId}:volume/${id}`,
        via: parentVia(v),
        tags: tagsToMap(v.Tags),
        region: opts.region,
        details: {
          kind: 'ebs-volume',
          sizeGiB: v.Size ?? 0,
          volumeType: v.VolumeType ?? 'unknown',
          availabilityZone: v.AvailabilityZone ?? 'unknown',
          attachedInstanceId: attachment?.InstanceId ?? null,
          deleteOnTermination: attachment ? (attachment.DeleteOnTermination ?? false) : null,
        },
      }),
    );
  }

  const seenEips = new Set<string>();
  for (const a of addresses) {
    const id = a.AllocationId;
    if (!id || seenEips.has(id)) continue;
    seenEips.add(id);
    const via =
      candidates.get(`AWS::EC2::EIP|${id}`)?.via ??
      candidates.get(`AWS::EC2::EIP|${a.PublicIp}`)?.via ??
      (a.InstanceId ? viaOf('AWS::EC2::Instance', a.InstanceId) : 'manual');
    resources.push(
      toResource({
        awsType: 'AWS::EC2::EIP',
        resourceId: id,
        arn: `arn:aws:ec2:${opts.region}:${opts.accountId}:elastic-ip/${id}`,
        via,
        tags: tagsToMap(a.Tags),
        region: opts.region,
        details: {
          kind: 'elastic-ip',
          allocationId: id,
          publicIp: a.PublicIp ?? 'unknown',
          associatedInstanceId: a.InstanceId ?? null,
          inUseBy: a.AssociationId && !a.InstanceId ? (a.NetworkInterfaceId ?? 'another resource') : null,
        },
      }),
    );
  }
  const foundEipKeys = new Set(addresses.flatMap((a) => [a.AllocationId, a.PublicIp]));
  gone += eipCandidates.filter((c) => !foundEipKeys.has(c.id)).length;

  // Everything else: generic, with tags from the Tagging API (needed for the system check).
  const ec2Types = new Set(['AWS::EC2::Instance', 'AWS::EC2::Volume', 'AWS::EC2::EIP']);
  const others = all.filter((c) => !ec2Types.has(c.awsType));
  const needTags = others
    .filter((c) => c.tags === null)
    .map((c) => ({ c, arn: c.arn ?? buildArn(c.awsType, c.id, opts.region, opts.accountId) }));
  const tagsByArn = await tagsForArns(
    needTags.map((n) => n.arn).filter((a): a is string => !!a),
    clients.tagging,
  );
  for (const c of others) {
    const arn = c.arn ?? buildArn(c.awsType, c.id, opts.region, opts.accountId);
    const tags = c.tags ?? (arn ? (tagsByArn.get(arn) ?? {}) : {});
    resources.push(
      toResource({ awsType: c.awsType, resourceId: c.id, arn, via: c.via, tags, region: opts.region, details: { kind: 'generic' } }),
    );
  }

  return { resources, gone };
}

function toResource(x: {
  awsType: string;
  resourceId: string;
  arn: string | null;
  via: DiscoveredVia;
  tags: Record<string, string>;
  region: string;
  details: ResourceDetails;
}): DiscoveredResource {
  const type = resourceTypeFromAwsType(x.awsType);
  const category = categoryOf(type);
  const partial = { type, details: x.details };
  return {
    type,
    resourceId: x.resourceId,
    arn: x.arn,
    awsType: x.awsType,
    name: x.tags['Name'] ?? null,
    region: x.region,
    discoveredVia: x.via,
    category,
    supported: category === 'supported',
    estMonthlyCost: estimateMonthlyCost(partial),
    tags: x.tags,
    details: x.details,
  };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

async function fromStack(
  stackName: string,
  cfn: CloudFormationClient,
): Promise<{ candidates: Candidate[]; skippedSystem: number; skippedConfig: number }> {
  let stack;
  try {
    stack = (await cfn.send(new DescribeStacksCommand({ StackName: stackName }))).Stacks?.[0];
  } catch (e) {
    if ((e as { name?: string }).name === 'ValidationError') {
      throw new DiscoveryError(`Stack "${stackName}" was not found in this region.`);
    }
    throw e;
  }
  if (!stack) throw new DiscoveryError(`Stack "${stackName}" was not found in this region.`);

  const summaries = [];
  for await (const page of paginateListStackResources({ client: cfn }, { StackName: stackName })) {
    summaries.push(...(page.StackResourceSummaries ?? []));
  }
  const live = summaries.filter((s) => s.PhysicalResourceId && s.ResourceStatus !== 'DELETE_COMPLETE');

  // A whole Antraal stack is skipped (safety rule 4).
  if (isSystemResource(stack.Tags)) {
    return { candidates: [], skippedSystem: live.length, skippedConfig: 0 };
  }

  let skippedConfig = 0;
  let skippedSystem = 0;
  const candidates: Candidate[] = [];
  for (const s of live) {
    const awsType = s.ResourceType ?? 'unknown';
    if (awsType === 'AWS::CloudFormation::Stack') {
      const nested = await fromStack(s.PhysicalResourceId!, cfn);
      candidates.push(...nested.candidates);
      skippedSystem += nested.skippedSystem;
      skippedConfig += nested.skippedConfig;
      continue;
    }
    if (isConfigType(awsType)) {
      skippedConfig++;
      continue;
    }
    candidates.push({ awsType, id: s.PhysicalResourceId!, arn: null, via: 'stack', tags: null });
  }
  return { candidates, skippedSystem, skippedConfig };
}

async function fromTag(tagKey: string, tagValue: string, tagging: ResourceGroupsTaggingAPIClient): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for await (const page of paginateGetResources(
    { client: tagging },
    { TagFilters: [{ Key: tagKey, Values: [tagValue] }] },
  )) {
    for (const m of page.ResourceTagMappingList ?? []) {
      if (!m.ResourceARN) continue;
      const p = parseArn(m.ResourceARN);
      out.push({ awsType: p.awsType, id: p.resourceId, arn: p.arn, via: 'tag', tags: tagsToMap(m.Tags) });
    }
  }
  return out;
}

export function validateTimeWindow(startTime: string, endTime: string, now: Date): { start: Date; end: Date } {
  const start = new Date(startTime);
  const end = new Date(endTime);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new DiscoveryError('startTime and endTime must be ISO dates.');
  }
  if (start >= end) throw new DiscoveryError('startTime must be before endTime.');
  const oldest = new Date(now.getTime() - CLOUDTRAIL_MAX_DAYS * 24 * 3600 * 1000);
  if (start < oldest) {
    throw new DiscoveryError(`CloudTrail event history only covers the last ${CLOUDTRAIL_MAX_DAYS} days.`);
  }
  return { start, end };
}

async function fromCloudTrail(startTime: string, endTime: string, cloudtrail: CloudTrailClient, now: Date): Promise<Candidate[]> {
  const { start, end } = validateTimeWindow(startTime, endTime, now);
  const out: Candidate[] = [];
  // One event name per call (LookupEvents takes a single attribute); calls run one after another
  // because LookupEvents is limited to ~2 requests per second (the SDK retries throttling).
  for (const [eventName, types] of Object.entries(CLOUDTRAIL_EVENTS)) {
    for await (const page of paginateLookupEvents(
      { client: cloudtrail },
      { LookupAttributes: [{ AttributeKey: 'EventName', AttributeValue: eventName }], StartTime: start, EndTime: end },
    )) {
      for (const ev of page.Events ?? []) {
        let detail: { errorCode?: string; responseElements?: Record<string, unknown> } = {};
        try {
          detail = ev.CloudTrailEvent ? JSON.parse(ev.CloudTrailEvent) : {};
        } catch {
          detail = {};
        }
        if (detail.errorCode) continue; // the call failed, nothing was created
        let found = false;
        for (const r of ev.Resources ?? []) {
          if (r.ResourceType && r.ResourceName && types.includes(r.ResourceType)) {
            const isArn = r.ResourceName.startsWith('arn:');
            const p = isArn ? parseArn(r.ResourceName) : null;
            out.push({
              awsType: r.ResourceType,
              id: p && r.ResourceType !== 'AWS::ElasticLoadBalancingV2::LoadBalancer' ? p.resourceId : r.ResourceName,
              arn: isArn ? r.ResourceName : null,
              via: 'cloudtrail',
              tags: null,
            });
            found = true;
          }
        }
        // AllocateAddress events often have no Resources entry; the ID is in the response.
        const allocationId = detail.responseElements?.['allocationId'];
        if (!found && eventName === 'AllocateAddress' && typeof allocationId === 'string') {
          out.push({ awsType: 'AWS::EC2::EIP', id: allocationId, arn: null, via: 'cloudtrail', tags: null });
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Describe helpers (filters instead of ID lists, so deleted IDs don't fail the whole call)
// ---------------------------------------------------------------------------

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function describeInstances(ids: string[], ec2: EC2Client): Promise<Instance[]> {
  const out: Instance[] = [];
  for (const batch of chunks([...new Set(ids)], 100)) {
    let token: string | undefined;
    do {
      const res = await ec2.send(
        new DescribeInstancesCommand({ Filters: [{ Name: 'instance-id', Values: batch }], NextToken: token }),
      );
      for (const r of res.Reservations ?? []) out.push(...(r.Instances ?? []));
      token = res.NextToken;
    } while (token);
  }
  return out;
}

async function describeVolumes(ids: string[], ec2: EC2Client): Promise<Volume[]> {
  const out: Volume[] = [];
  for (const batch of chunks(ids, 100)) {
    let token: string | undefined;
    do {
      const res = await ec2.send(
        new DescribeVolumesCommand({ Filters: [{ Name: 'volume-id', Values: batch }], NextToken: token }),
      );
      out.push(...(res.Volumes ?? []));
      token = res.NextToken;
    } while (token);
  }
  return out;
}

async function describeAddresses(
  q: { allocationIds: string[]; publicIps: string[]; instanceIds: string[] },
  ec2: EC2Client,
): Promise<Address[]> {
  const out: Address[] = [];
  const filters: Array<[string, string[]]> = [
    ['allocation-id', q.allocationIds],
    ['public-ip', q.publicIps],
    ['instance-id', q.instanceIds],
  ];
  for (const [name, values] of filters) {
    for (const batch of chunks([...new Set(values)], 100)) {
      const res = await ec2.send(new DescribeAddressesCommand({ Filters: [{ Name: name, Values: batch }] }));
      out.push(...(res.Addresses ?? []));
    }
  }
  return out;
}

async function tagsForArns(arns: string[], tagging: ResourceGroupsTaggingAPIClient): Promise<Map<string, Record<string, string>>> {
  const map = new Map<string, Record<string, string>>();
  for (const batch of chunks([...new Set(arns)], 100)) {
    const res = await tagging.send(new GetResourcesCommand({ ResourceARNList: batch }));
    for (const m of res.ResourceTagMappingList ?? []) {
      if (m.ResourceARN) map.set(m.ResourceARN, tagsToMap(m.Tags));
    }
  }
  return map;
}
