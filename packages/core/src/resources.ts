import { SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE } from './constants';
import type { ResourceCategory, ResourceType } from './types';

/**
 * CloudFormation / Tagging API type strings -> Antraal resource type.
 * Anything not listed is 'unsupported' (CLAUDE.md §4: listed, untouched).
 */
const AWS_TYPE_MAP: Record<string, ResourceType> = {
  'AWS::EC2::Instance': 'ec2-instance',
  'AWS::EC2::Volume': 'ebs-volume',
  'AWS::EC2::EIP': 'elastic-ip',
  'AWS::RDS::DBInstance': 'rds-instance',
  'AWS::EC2::NatGateway': 'nat-gateway',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'load-balancer',
  'AWS::ElasticLoadBalancing::LoadBalancer': 'load-balancer',
  'AWS::Lambda::Function': 'lambda-function',
  'AWS::ApiGateway::RestApi': 'api-gateway',
  'AWS::ApiGatewayV2::Api': 'api-gateway',
  'AWS::S3::Bucket': 's3-bucket',
  'AWS::DynamoDB::Table': 'dynamodb-table',
};

export function resourceTypeFromAwsType(awsType: string): ResourceType {
  return AWS_TYPE_MAP[awsType] ?? 'unsupported';
}

/** The handling matrix from CLAUDE.md §4. */
const CATEGORY: Record<ResourceType, ResourceCategory> = {
  'ec2-instance': 'supported',
  'ebs-volume': 'supported',
  'elastic-ip': 'supported',
  // Stretch: becomes 'supported' only if the RDS work is finished (see RDS_SUPPORTED).
  'rds-instance': 'unsupported',
  'nat-gateway': 'warn-only',
  'load-balancer': 'warn-only',
  'lambda-function': 'near-zero',
  'api-gateway': 'near-zero',
  's3-bucket': 'near-zero',
  'dynamodb-table': 'near-zero',
  unsupported: 'unsupported',
};

/**
 * Flip to true only when the RDS sleep/wake workflow actually works.
 * Never claim a feature that doesn't work (CLAUDE.md §1).
 */
export const RDS_SUPPORTED = false;

export function categoryOf(type: ResourceType): ResourceCategory {
  if (type === 'rds-instance' && RDS_SUPPORTED) return 'supported';
  return CATEGORY[type];
}

export function isSupported(type: ResourceType): boolean {
  return categoryOf(type) === 'supported';
}

/** Short explanation shown next to each category in the UI. */
export const CATEGORY_LABELS: Record<ResourceCategory, string> = {
  supported: 'Antraal can put this to sleep and wake it',
  'near-zero': 'Already near ₹0 when idle, left untouched',
  'warn-only': 'Costs money while idle, Antraal only warns (not touched)',
  unsupported: 'Not supported in this version, left untouched',
};

/**
 * True if the tags mark the resource as part of Antraal itself (safety rule 4).
 * Accepts AWS SDK tag lists ({Key, Value}[]) or a plain map.
 */
export function isSystemResource(
  tags:
    | Record<string, string>
    | ReadonlyArray<{ Key?: string | undefined; Value?: string | undefined }>
    | undefined
    | null,
): boolean {
  if (!tags) return false;
  if (Array.isArray(tags)) {
    return tags.some((t) => t.Key === SYSTEM_TAG_KEY && t.Value === SYSTEM_TAG_VALUE);
  }
  return (tags as Record<string, string>)[SYSTEM_TAG_KEY] === SYSTEM_TAG_VALUE;
}

/** Converts an AWS SDK tag list to a plain map (entries without a key are dropped). */
export function tagsToMap(
  tags: ReadonlyArray<{ Key?: string | undefined; Value?: string | undefined }> | undefined | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of tags ?? []) {
    if (t.Key) out[t.Key] = t.Value ?? '';
  }
  return out;
}
