// Test-only: a slept demo project (one instance, AMI ready, holding a wake lock). Not used at runtime.
import { buildWakeLock, nowEpochSeconds, type Ec2Manifest, type Plan, type PlanAction, type Project } from '@antraal/core';
import { MemoryManifestFiles } from '../sleep/store';
import { MemoryWakeStore } from './store';

export const P = 'proj1';
export const PLAN = 'plan1';
export const OLD = 'i-0old';
export const AMI = 'ami-0rp';
export const NEW = 'i-0new';
export const NEW_DNS = 'ec2-13-200-9-9.ap-south-1.compute.amazonaws.com';

export function project(overrides: Partial<Project> = {}): Project {
  return {
    projectId: P,
    name: 'Campus Guestbook',
    status: 'waking',
    appScheme: 'http',
    appPort: 80,
    appPath: '/',
    healthCheckPort: 80,
    healthCheckPath: '/health',
    currentAppUrl: null,
    activePlanId: PLAN,
    wakePlanId: PLAN,
    autoSleepHours: null,
    lastVisitAt: null,
    errorMessage: null,
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-19T04:30:00.000Z',
    ...overrides,
  };
}

function action(resourceId: string, kind: PlanAction['kind'], resourceType: PlanAction['resourceType']): PlanAction {
  return { resourceId, resourceType, kind, restorePoint: 'none', restoredOnWake: false, estCostBefore: null, estCostAfter: null, notes: [] };
}

export function plan(overrides: Partial<Plan> = {}): Plan {
  return {
    planId: PLAN,
    projectId: P,
    state: 'completed',
    actions: [
      action(OLD, 'ec2-image-and-terminate', 'ec2-instance'),
      action('vol-0root', 'ebs-covered-by-ami', 'ebs-volume'),
      action('vol-0leftover', 'ebs-snapshot-and-delete', 'ebs-volume'),
      action('eipalloc-0ip', 'eip-record-and-release', 'elastic-ip'),
    ],
    costBefore: null,
    costAfter: null,
    warnings: [],
    createdAt: '2026-12-19T03:00:00.000Z',
    approvedAt: '2026-12-19T03:59:00.000Z',
    approvedBy: 'user:abc',
    executionArn: null,
    ...overrides,
  };
}

export function manifest(overrides: Partial<Ec2Manifest> = {}): Ec2Manifest {
  return {
    kind: 'ec2-instance',
    projectId: P,
    resourceId: OLD,
    amiId: AMI,
    originalImageId: 'ami-al2023',
    instanceType: 't3.micro',
    subnetId: 'subnet-1',
    vpcId: 'vpc-1',
    availabilityZone: 'ap-south-1a',
    securityGroupIds: ['sg-1'],
    iamInstanceProfileArn: 'arn:aws:iam::123456789012:instance-profile/guestbook',
    keyName: null,
    userDataBase64: 'IyEvYmluL2Jhc2g=',
    // As captured from an instance that an earlier wake had already relaunched.
    tags: { project: 'antraal-demo', Name: 'guestbook', 'antraal:woken-from': 'i-0older' },
    blockDeviceMappings: [
      { deviceName: '/dev/xvda', volumeId: 'vol-0root', sizeGiB: 8, volumeType: 'gp3', deleteOnTermination: true, encrypted: false, iops: null, throughput: null },
    ],
    elasticIp: { allocationId: 'eipalloc-0ip', publicIp: '13.200.1.1' },
    hadPublicIp: true,
    capturedAt: '2026-12-19T04:00:00.000Z',
    ...overrides,
  };
}

/** A store and S3 holding everything a wake needs, with the lock taken at `lockedAt`. */
export async function sleptProject(lockedAt: Date) {
  const store = new MemoryWakeStore();
  const files = new MemoryManifestFiles();
  const lock = buildWakeLock(P, nowEpochSeconds(lockedAt));
  store.projects.set(P, project());
  store.plans.set(PLAN, plan());
  store.locks.set(P, lock);
  const s3Key = `manifests/${P}/${OLD}.json`;
  await files.put(s3Key, manifest());
  store.manifests.set(`${P}/${OLD}`, {
    projectId: P,
    resourceId: OLD,
    kind: 'ec2-instance',
    restorePointId: AMI,
    restorePointState: 'available',
    s3Key,
    createdAt: '2026-12-19T04:00:00.000Z',
  });
  return { store, files, lockAcquiredAt: lock.acquiredAt };
}
