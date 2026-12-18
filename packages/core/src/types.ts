/**
 * Shared contract for every Antraal module (CLAUDE.md §7, §8).
 * Changing anything here needs a PR reviewed by the other teammate (CLAUDE.md §16).
 *
 * Conventions:
 * - Timestamps are ISO-8601 strings in UTC (e.g. "2026-12-18T07:30:00.000Z").
 * - Costs are estimated USD per month; `null` means "price not filled in yet".
 */

// ---------------------------------------------------------------------------
// Project
// ---------------------------------------------------------------------------

export type ProjectStatus =
  | 'awake'
  | 'sleeping'
  | 'waking'
  | 'sleeping-in-progress'
  | 'error';

export type AppScheme = 'http' | 'https';

export interface Project {
  projectId: string;
  name: string;
  status: ProjectStatus;
  /**
   * The app's address is rebuilt from these parts after every wake, because the
   * public IP changes (decision D5). Example: http://<new-public-dns>:80/
   */
  appScheme: AppScheme;
  appPort: number;
  appPath: string;
  healthCheckPort: number;
  healthCheckPath: string;
  /** Full URL of the app while awake, set after a successful wake or on creation. */
  currentAppUrl: string | null;
  /** The plan used for the last sleep; auto-sleep reuses it (stretch). */
  activePlanId: string | null;
  /**
   * The activePlanId a wake was last started for (set by the wake link). If it still equals
   * activePlanId, an 'error' status means the *wake* failed, so waking again is safe. Otherwise
   * the *sleep* failed and the old instance may still be running: never wake on top of it.
   */
  wakePlanId?: string | null;
  /** Auto-sleep after this many idle hours (stretch). `null` = off. */
  autoSleepHours: number | null;
  lastVisitAt: string | null;
  /** Human-readable reason when status is 'error'. */
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Resources (CLAUDE.md §4 matrix)
// ---------------------------------------------------------------------------

export type ResourceType =
  | 'ec2-instance'
  | 'ebs-volume'
  | 'elastic-ip'
  | 'rds-instance'
  | 'nat-gateway'
  | 'load-balancer'
  | 'lambda-function'
  | 'api-gateway'
  | 's3-bucket'
  | 'dynamodb-table'
  | 'unsupported';

/** How the UI groups resources on the project detail page (CLAUDE.md §10.3). */
export type ResourceCategory = 'supported' | 'near-zero' | 'warn-only' | 'unsupported';

export type DiscoveredVia = 'stack' | 'tag' | 'cloudtrail' | 'manual';

export interface Resource {
  projectId: string;
  type: ResourceType;
  /** Native AWS ID: i-..., vol-..., eipalloc-..., DB identifier, ARN for others. */
  resourceId: string;
  arn: string | null;
  /** Original AWS type string, e.g. "AWS::EC2::Instance" (useful for 'unsupported'). */
  awsType: string;
  name: string | null;
  region: string;
  discoveredVia: DiscoveredVia;
  category: ResourceCategory;
  /** True when Antraal can sleep/wake it (category 'supported'). */
  supported: boolean;
  estMonthlyCost: number | null;
  tags: Record<string, string>;
  /** Type-specific facts the planner needs. */
  details: ResourceDetails;
}

export type ResourceDetails =
  | Ec2InstanceDetails
  | EbsVolumeDetails
  | ElasticIpDetails
  | RdsInstanceDetails
  | GenericDetails;

export interface Ec2InstanceDetails {
  kind: 'ec2-instance';
  instanceType: string;
  state: string;
  availabilityZone: string;
  /** Volume IDs attached to the instance (all covered by the AMI, decision D6). */
  attachedVolumeIds: string[];
  rootDeviceType: 'ebs' | 'instance-store';
  publicIp: string | null;
}

export interface EbsVolumeDetails {
  kind: 'ebs-volume';
  sizeGiB: number;
  volumeType: string;
  availabilityZone: string;
  /** null when unattached (orphaned). */
  attachedInstanceId: string | null;
  deleteOnTermination: boolean | null;
}

export interface ElasticIpDetails {
  kind: 'elastic-ip';
  allocationId: string;
  publicIp: string;
  associatedInstanceId: string | null;
  /** Network interface using it when that is not an instance (e.g. a NAT gateway). Never released. */
  inUseBy?: string | null;
}

export interface RdsInstanceDetails {
  kind: 'rds-instance';
  instanceClass: string;
  engine: string;
  allocatedStorageGiB: number;
  multiAz: boolean;
}

export interface GenericDetails {
  kind: 'generic';
}

// ---------------------------------------------------------------------------
// Sleep plan
// ---------------------------------------------------------------------------

export type PlanActionKind =
  /** Capture config -> CreateImage (with reboot) -> wait available -> terminate. */
  | 'ec2-image-and-terminate'
  /** Unattached volume: snapshot -> wait completed -> delete. */
  | 'ebs-snapshot-and-delete'
  /** Attached volume: covered by the instance's AMI, nothing separate to do (D6). */
  | 'ebs-covered-by-ami'
  /** Record allocation + association in manifest -> release. */
  | 'eip-record-and-release'
  /** Stretch: snapshot -> wait available -> delete. */
  | 'rds-snapshot-and-delete'
  /** NAT Gateway, load balancer: shown as a warning, untouched. */
  | 'warn-only'
  /** Lambda, API Gateway, S3, DynamoDB: already near zero when idle. */
  | 'leave-untouched'
  | 'unsupported';

export type RestorePointKind = 'ami' | 'ebs-snapshot' | 'rds-snapshot' | 'manifest-only' | 'none';

/** Actions that delete, terminate or release something. Safety rules apply to these. */
export const DESTRUCTIVE_ACTION_KINDS: readonly PlanActionKind[] = [
  'ec2-image-and-terminate',
  'ebs-snapshot-and-delete',
  'eip-record-and-release',
  'rds-snapshot-and-delete',
];

export interface PlanAction {
  resourceId: string;
  resourceType: ResourceType;
  kind: PlanActionKind;
  restorePoint: RestorePointKind;
  /** Whether the wake workflow brings this resource back. */
  restoredOnWake: boolean;
  estCostBefore: number | null;
  estCostAfter: number | null;
  /** Plain-language notes shown on the plan screen. */
  notes: string[];
}

export type PlanState =
  | 'draft'
  | 'approved'
  | 'executing'
  | 'completed'
  | 'partially-failed'
  | 'failed';

export interface Plan {
  planId: string;
  projectId: string;
  state: PlanState;
  actions: PlanAction[];
  /** Sum of estimates; null if any needed price is missing. */
  costBefore: number | null;
  costAfter: number | null;
  /** Warnings shown above the Approve button (boot warning, NAT/ALB, etc.). */
  warnings: string[];
  createdAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  executionArn: string | null;
}

// ---------------------------------------------------------------------------
// Manifests: everything needed to bring a resource back (CLAUDE.md §8)
// ---------------------------------------------------------------------------

export interface BlockDeviceManifest {
  deviceName: string;
  volumeId: string;
  sizeGiB: number;
  volumeType: string;
  deleteOnTermination: boolean;
  encrypted: boolean;
  iops: number | null;
  throughput: number | null;
}

export interface Ec2Manifest {
  kind: 'ec2-instance';
  projectId: string;
  resourceId: string;
  /** AMI created by Antraal (restore point). */
  amiId: string;
  originalImageId: string;
  instanceType: string;
  subnetId: string;
  vpcId: string;
  availabilityZone: string;
  securityGroupIds: string[];
  iamInstanceProfileArn: string | null;
  keyName: string | null;
  /** Base64 user data from DescribeInstanceAttribute, or null if none. */
  userDataBase64: string | null;
  tags: Record<string, string>;
  blockDeviceMappings: BlockDeviceManifest[];
  /** Recorded only; not re-allocated on wake (CLAUDE.md §4). */
  elasticIp: { allocationId: string; publicIp: string } | null;
  hadPublicIp: boolean;
  capturedAt: string;
}

export interface EbsManifest {
  kind: 'ebs-volume';
  projectId: string;
  resourceId: string;
  snapshotId: string;
  sizeGiB: number;
  volumeType: string;
  availabilityZone: string;
  encrypted: boolean;
  kmsKeyId: string | null;
  iops: number | null;
  throughput: number | null;
  tags: Record<string, string>;
  capturedAt: string;
}

export interface EipManifest {
  kind: 'elastic-ip';
  projectId: string;
  resourceId: string;
  allocationId: string;
  publicIp: string;
  associatedInstanceId: string | null;
  tags: Record<string, string>;
  capturedAt: string;
}

export interface RdsManifest {
  kind: 'rds-instance';
  projectId: string;
  resourceId: string;
  snapshotId: string;
  instanceClass: string;
  engine: string;
  dbSubnetGroupName: string | null;
  vpcSecurityGroupIds: string[];
  multiAz: boolean;
  publiclyAccessible: boolean;
  tags: Record<string, string>;
  capturedAt: string;
}

export type Manifest = Ec2Manifest | EbsManifest | EipManifest | RdsManifest;

/** Summary row stored in DynamoDB; the full manifest JSON lives in S3. */
export interface ManifestRecord {
  projectId: string;
  resourceId: string;
  kind: Manifest['kind'];
  /** AMI ID, snapshot ID, or null for manifest-only (EIP). */
  restorePointId: string | null;
  /** 'pending' until the AMI/snapshot is confirmed available (safety rule 2). */
  restorePointState: 'pending' | 'available' | 'failed' | 'none';
  s3Key: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Audit log (safety rule 6)
// ---------------------------------------------------------------------------

export type AuditResult = 'success' | 'failure' | 'skipped';

export interface AuditEntry {
  projectId: string;
  /** ISO timestamp; also part of the sort key. */
  timestamp: string;
  auditId: string;
  /** Who did it: "user:<cognito-sub>", "workflow:sleep", "workflow:wake", "wake-link". */
  actor: string;
  /** Short verb, e.g. "CreateImage", "TerminateInstances", "ApprovePlan". */
  action: string;
  resourceId: string | null;
  result: AuditResult;
  before: unknown;
  after: unknown;
  details: string | null;
}

// ---------------------------------------------------------------------------
// Wake lock (safety rule 7, decision D8)
// ---------------------------------------------------------------------------

export interface WakeLock {
  projectId: string;
  executionArn: string | null;
  acquiredAt: string;
  /** Epoch seconds. The lock may be taken over once this is in the past. */
  expiresAt: number;
  /** Epoch seconds for DynamoDB TTL cleanup only. Never used to decide ownership. */
  ttl: number;
}
