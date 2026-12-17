// Test-only helpers: a typical demo project (CLAUDE.md §12). Not exported from index.ts.
import type { PriceTable } from './pricing';
import type { Resource } from './types';

/** Made-up prices so the arithmetic can be checked. Real prices: pricing/ap-south-1.json. */
export const FAKE_PRICES: PriceTable = {
  region: 'test',
  currency: 'USD',
  checkedAt: null,
  ec2: { onDemandHourly: { 't3.micro': 0.01 } },
  ebs: { gbMonth: { gp3: 0.1 }, snapshotGbMonth: 0.05 },
  publicIpv4: { hourly: 0.005 },
  rds: { onDemandHourly: {}, storageGbMonth: null, snapshotGbMonth: null },
  natGateway: { hourly: 0.05 },
  loadBalancer: { albHourly: 0.03, nlbHourly: null },
};

const base = {
  projectId: 'demo',
  arn: null,
  name: null,
  region: 'ap-south-1',
  discoveredVia: 'stack' as const,
  estMonthlyCost: null,
  tags: {} as Record<string, string>,
};

export function ec2(overrides: Partial<Resource> = {}, details: Record<string, unknown> = {}): Resource {
  return {
    ...base,
    type: 'ec2-instance',
    resourceId: 'i-app',
    awsType: 'AWS::EC2::Instance',
    category: 'supported',
    supported: true,
    details: {
      kind: 'ec2-instance',
      instanceType: 't3.micro',
      state: 'running',
      availabilityZone: 'ap-south-1a',
      attachedVolumeIds: ['vol-root'],
      rootDeviceType: 'ebs',
      publicIp: '13.0.0.1',
      ...details,
    } as Resource['details'],
    ...overrides,
  };
}

export function volume(
  resourceId: string,
  attachedInstanceId: string | null,
  sizeGiB = 8,
  overrides: Partial<Resource> = {},
): Resource {
  return {
    ...base,
    type: 'ebs-volume',
    resourceId,
    awsType: 'AWS::EC2::Volume',
    category: 'supported',
    supported: true,
    details: {
      kind: 'ebs-volume',
      sizeGiB,
      volumeType: 'gp3',
      availabilityZone: 'ap-south-1a',
      attachedInstanceId,
      deleteOnTermination: attachedInstanceId ? true : null,
    },
    ...overrides,
  };
}

export function eip(associatedInstanceId: string | null = 'i-app'): Resource {
  return {
    ...base,
    type: 'elastic-ip',
    resourceId: 'eipalloc-1',
    awsType: 'AWS::EC2::EIP',
    category: 'supported',
    supported: true,
    details: { kind: 'elastic-ip', allocationId: 'eipalloc-1', publicIp: '13.0.0.1', associatedInstanceId },
  };
}

export function generic(type: Resource['type'], resourceId: string, awsType: string, tags: Record<string, string> = {}): Resource {
  return {
    ...base,
    type,
    resourceId,
    awsType,
    category: 'near-zero',
    supported: false,
    tags,
    details: { kind: 'generic' },
  };
}

/** The demo project from CLAUDE.md §12. */
export function demoProject(): Resource[] {
  return [
    ec2(),
    volume('vol-root', 'i-app', 8),
    volume('vol-orphan', null, 1),
    eip('i-app'),
    generic('dynamodb-table', 'notes-table', 'AWS::DynamoDB::Table'),
    generic('lambda-function', 'notes-fn', 'AWS::Lambda::Function'),
  ];
}
