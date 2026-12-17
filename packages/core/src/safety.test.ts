import { describe, expect, it } from 'vitest';
import { buildPlan } from './planner';
import {
  SafetyError,
  approvePlan,
  assertDestructiveActionAllowed,
  assertInApprovedPlan,
  assertRestorePointReady,
} from './safety';
import { FAKE_PRICES, demoProject } from './testFixtures';
import type { ManifestRecord, Plan } from './types';

const NOW = '2026-12-18T05:00:00.000Z';
const draft = (): Plan =>
  buildPlan({ projectId: 'demo', planId: 'plan1', resources: demoProject(), now: NOW, prices: FAKE_PRICES });
const approved = (): Plan => approvePlan(draft(), 'user:abc', NOW);

const manifest = (overrides: Partial<ManifestRecord> = {}): ManifestRecord => ({
  projectId: 'demo',
  resourceId: 'i-app',
  kind: 'ec2-instance',
  restorePointId: 'ami-123',
  restorePointState: 'available',
  s3Key: 'manifests/demo/i-app.json',
  createdAt: NOW,
  ...overrides,
});

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof SafetyError) return e.code;
    throw e;
  }
  return undefined;
}

describe('approvePlan (rule 1: dry run by default)', () => {
  it('approves a draft and records who and when', () => {
    expect(approved()).toMatchObject({ state: 'approved', approvedBy: 'user:abc', approvedAt: NOW });
  });

  it('does not change the original plan', () => {
    const d = draft();
    approvePlan(d, 'user:abc', NOW);
    expect(d.state).toBe('draft');
  });

  it('refuses to approve twice, without a user, or with nothing to sleep', () => {
    expect(codeOf(() => approvePlan(approved(), 'user:abc', NOW))).toBe('invalid-transition');
    expect(codeOf(() => approvePlan(draft(), '', NOW))).toBe('invalid-transition');
    const empty = { ...draft(), actions: draft().actions.filter((a) => a.kind === 'leave-untouched') };
    expect(codeOf(() => approvePlan(empty, 'user:abc', NOW))).toBe('invalid-transition');
  });
});

describe('assertInApprovedPlan (rule 3)', () => {
  it('allows an action that is in the approved plan', () => {
    expect(assertInApprovedPlan(approved(), 'demo', 'i-app', 'ec2-image-and-terminate').resourceId).toBe('i-app');
  });

  it('rejects draft plans, unknown resources, other actions and other projects', () => {
    expect(codeOf(() => assertInApprovedPlan(draft(), 'demo', 'i-app', 'ec2-image-and-terminate'))).toBe('plan-not-approved');
    expect(codeOf(() => assertInApprovedPlan(approved(), 'demo', 'i-other', 'ec2-image-and-terminate'))).toBe('not-in-approved-plan');
    expect(codeOf(() => assertInApprovedPlan(approved(), 'demo', 'vol-root', 'ebs-snapshot-and-delete'))).toBe('wrong-action');
    expect(codeOf(() => assertInApprovedPlan(approved(), 'other', 'i-app', 'ec2-image-and-terminate'))).toBe('not-in-approved-plan');
  });

  it('rejects completed or failed plans', () => {
    expect(codeOf(() => assertInApprovedPlan({ ...approved(), state: 'completed' }, 'demo', 'i-app', 'ec2-image-and-terminate'))).toBe('plan-not-approved');
  });
});

describe('assertRestorePointReady (rule 2)', () => {
  it('allows delete only once the restore point is available', () => {
    expect(() => assertRestorePointReady('ec2-image-and-terminate', 'i-app', manifest())).not.toThrow();
    expect(codeOf(() => assertRestorePointReady('ec2-image-and-terminate', 'i-app', manifest({ restorePointState: 'pending' })))).toBe('restore-point-not-ready');
    expect(codeOf(() => assertRestorePointReady('ec2-image-and-terminate', 'i-app', manifest({ restorePointState: 'failed' })))).toBe('restore-point-not-ready');
    expect(codeOf(() => assertRestorePointReady('ec2-image-and-terminate', 'i-app', manifest({ restorePointId: null })))).toBe('restore-point-not-ready');
    expect(codeOf(() => assertRestorePointReady('ec2-image-and-terminate', 'i-app', null))).toBe('restore-point-not-ready');
    expect(codeOf(() => assertRestorePointReady('ec2-image-and-terminate', 'i-app', manifest({ resourceId: 'i-other' })))).toBe('restore-point-not-ready');
  });

  it('EIP needs a saved manifest but no snapshot', () => {
    const m = manifest({ resourceId: 'eipalloc-1', kind: 'elastic-ip', restorePointId: null, restorePointState: 'none' });
    expect(() => assertRestorePointReady('eip-record-and-release', 'eipalloc-1', m)).not.toThrow();
    expect(codeOf(() => assertRestorePointReady('eip-record-and-release', 'eipalloc-1', null))).toBe('restore-point-not-ready');
  });
});

describe('assertDestructiveActionAllowed (all rules together)', () => {
  const ok = {
    plan: approved(),
    projectId: 'demo',
    resourceId: 'i-app',
    kind: 'ec2-image-and-terminate' as const,
    liveTags: [{ Key: 'Name', Value: 'demo-app' }],
    manifest: manifest(),
  };

  it('passes when every rule holds', () => {
    expect(assertDestructiveActionAllowed(ok).kind).toBe('ec2-image-and-terminate');
  });

  it('blocks antraal:system resources even if they are in the plan (rule 4)', () => {
    expect(codeOf(() => assertDestructiveActionAllowed({ ...ok, liveTags: { 'antraal:system': 'true' } }))).toBe('system-resource');
  });

  it('blocks non-destructive kinds, unapproved plans and missing restore points', () => {
    expect(codeOf(() => assertDestructiveActionAllowed({ ...ok, kind: 'leave-untouched' }))).toBe('not-destructive');
    expect(codeOf(() => assertDestructiveActionAllowed({ ...ok, plan: draft() }))).toBe('plan-not-approved');
    expect(codeOf(() => assertDestructiveActionAllowed({ ...ok, manifest: manifest({ restorePointState: 'pending' }) }))).toBe('restore-point-not-ready');
  });

  it('never lets an attached volume be deleted separately (it is covered by the AMI)', () => {
    expect(codeOf(() => assertDestructiveActionAllowed({ ...ok, resourceId: 'vol-root', kind: 'ebs-snapshot-and-delete' }))).toBe('wrong-action');
  });
});
