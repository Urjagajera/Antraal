import { describe, expect, it } from 'vitest';
import { BOOT_WARNING, IP_CHANGE_WARNING, buildPlan } from './planner';
import { FAKE_PRICES, demoProject, ec2, eip, generic, volume } from './testFixtures';
import type { Resource } from './types';

const NOW = '2026-12-18T05:00:00.000Z';
const plan = (resources: Resource[]) =>
  buildPlan({ projectId: 'demo', planId: 'plan1', resources, now: NOW, prices: FAKE_PRICES });
const actionFor = (p: ReturnType<typeof plan>, id: string) => p.actions.find((a) => a.resourceId === id)!;

describe('buildPlan on the demo project', () => {
  const p = plan(demoProject());

  it('is a dry run: draft, not approved, no execution', () => {
    expect(p.state).toBe('draft');
    expect(p.approvedAt).toBeNull();
    expect(p.approvedBy).toBeNull();
    expect(p.executionArn).toBeNull();
    expect(p.createdAt).toBe(NOW);
  });

  it('has one action per resource following the matrix', () => {
    expect(p.actions).toHaveLength(6);
    expect(actionFor(p, 'i-app')).toMatchObject({ kind: 'ec2-image-and-terminate', restorePoint: 'ami', restoredOnWake: true });
    expect(actionFor(p, 'vol-root')).toMatchObject({ kind: 'ebs-covered-by-ami', restorePoint: 'ami', restoredOnWake: true });
    expect(actionFor(p, 'vol-orphan')).toMatchObject({ kind: 'ebs-snapshot-and-delete', restorePoint: 'ebs-snapshot', restoredOnWake: false });
    expect(actionFor(p, 'eipalloc-1')).toMatchObject({ kind: 'eip-record-and-release', restorePoint: 'manifest-only', restoredOnWake: false });
    expect(actionFor(p, 'notes-table').kind).toBe('leave-untouched');
    expect(actionFor(p, 'notes-fn').kind).toBe('leave-untouched');
  });

  it('estimates cost before and after', () => {
    // Before: EC2 7.30 + public IP 3.65 + root 0.80 + orphan 0.10 + EIP 0 (on instance) + 0 + 0
    expect(p.costBefore).toBe(11.85);
    // After: AMI 8 GiB x 0.05 = 0.40 + orphan snapshot 1 GiB x 0.05 = 0.05
    expect(p.costAfter).toBe(0.45);
  });

  it('warns about starting on boot and the IP change', () => {
    expect(p.warnings).toContain(BOOT_WARNING);
    expect(p.warnings).toContain(IP_CHANGE_WARNING);
  });
});

describe('buildPlan edge cases', () => {
  it('never includes antraal:system resources', () => {
    const p = plan([...demoProject(), generic('lambda-function', 'antraal-fn', 'AWS::Lambda::Function', { 'antraal:system': 'true' })]);
    expect(p.actions.map((a) => a.resourceId)).not.toContain('antraal-fn');
    expect(p.warnings.some((w) => w.includes('antraal-fn'))).toBe(true);
  });

  it('leaves volumes attached to instances outside the plan untouched', () => {
    const p = plan([volume('vol-x', 'i-someone-else')]);
    expect(actionFor(p, 'vol-x').kind).toBe('unsupported');
  });

  it('does not sleep instance-store or terminated instances, nor their volumes', () => {
    const p1 = plan([ec2({}, { rootDeviceType: 'instance-store' }), volume('vol-root', 'i-app')]);
    expect(actionFor(p1, 'i-app').kind).toBe('unsupported');
    expect(actionFor(p1, 'vol-root').kind).toBe('unsupported');
    const p2 = plan([ec2({}, { state: 'terminated' })]);
    expect(actionFor(p2, 'i-app').kind).toBe('unsupported');
    expect(p2.warnings).not.toContain(BOOT_WARNING);
  });

  it('can sleep a stopped instance', () => {
    expect(actionFor(plan([ec2({}, { state: 'stopped', attachedVolumeIds: [] })]), 'i-app').kind).toBe('ec2-image-and-terminate');
  });

  it("doesn't guess AMI cost when an attached volume's size is unknown", () => {
    const p = plan([ec2()]); // vol-root not in the resource list
    expect(actionFor(p, 'i-app').estCostAfter).toBeNull();
    expect(p.costAfter).toBeNull();
  });

  it('an unassociated EIP costs money before and nothing after', () => {
    const a = actionFor(plan([eip(null)]), 'eipalloc-1');
    expect(a.estCostBefore).toBe(3.65);
    expect(a.estCostAfter).toBe(0);
  });

  it('warn-only resources keep their cost and add a warning', () => {
    const nat = { ...generic('nat-gateway', 'nat-1', 'AWS::EC2::NatGateway'), category: 'warn-only' as const };
    const p = plan([nat]);
    expect(actionFor(p, 'nat-1')).toMatchObject({ kind: 'warn-only', estCostBefore: 36.5, estCostAfter: 36.5 });
    expect(p.warnings.some((w) => w.includes('nat-1'))).toBe(true);
  });

  it('unsupported resources are listed and left out of the totals', () => {
    const p = plan([eip(null), generic('unsupported', 'queue-1', 'AWS::SQS::Queue')]);
    expect(actionFor(p, 'queue-1').kind).toBe('unsupported');
    expect(p.costBefore).toBe(3.65);
    expect(p.warnings.some((w) => w.includes('queue-1'))).toBe(true);
  });

  it('RDS is unsupported until the stretch works', () => {
    const rds: Resource = {
      ...generic('rds-instance', 'db-1', 'AWS::RDS::DBInstance'),
      details: { kind: 'rds-instance', instanceClass: 'db.t3.micro', engine: 'postgres', allocatedStorageGiB: 20, multiAz: false },
    };
    expect(actionFor(plan([rds]), 'db-1').kind).toBe('unsupported');
  });
});

describe('buildPlan never deletes more than it shows', () => {
  it('lists an attached volume that the owner left out of the project', () => {
    const p = plan([ec2({}, { attachedVolumeIds: ['vol-root', 'vol-data'] }), volume('vol-root', 'i-app', 8)]);
    expect(actionFor(p, 'vol-data')).toMatchObject({ kind: 'ebs-covered-by-ami', restorePoint: 'ami', estCostBefore: null });
    expect(actionFor(p, 'vol-data').notes.join(' ')).toContain('deleted with it');
  });

  it('does not add volumes of an instance that is not slept', () => {
    const p = plan([ec2({}, { rootDeviceType: 'instance-store', attachedVolumeIds: ['vol-data'] })]);
    expect(p.actions.map((a) => a.resourceId)).toEqual(['i-app']);
  });

  it('leaves an Elastic IP alone while something that keeps running uses it', () => {
    const nat = eip(null);
    nat.details = { ...nat.details, inUseBy: 'eni-nat' } as typeof nat.details;
    expect(actionFor(plan([nat]), 'eipalloc-1')).toMatchObject({ kind: 'warn-only', restorePoint: 'none' });
    expect(actionFor(plan([eip('i-other')]), 'eipalloc-1').kind).toBe('unsupported');
  });

  it('does not sleep an instance that belongs to an Auto Scaling group', () => {
    const p = plan([ec2({ tags: { 'aws:autoscaling:groupName': 'web' } }), volume('vol-root', 'i-app', 8), eip('i-app')]);
    expect(actionFor(p, 'i-app').kind).toBe('unsupported');
    expect(actionFor(p, 'i-app').notes.join(' ')).toContain('Auto Scaling');
    expect(p.actions.some((a) => a.kind === 'eip-record-and-release' || a.kind === 'ebs-snapshot-and-delete')).toBe(false);
  });
});
