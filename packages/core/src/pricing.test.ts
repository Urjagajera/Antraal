import { describe, expect, it } from 'vitest';
import {
  AP_SOUTH_1_PRICES,
  estimateMonthlyCost,
  estimateSnapshotMonthlyCost,
  sumCosts,
  type PriceTable,
} from './pricing';

// Made-up numbers for testing the arithmetic only. Real prices live in pricing/ap-south-1.json.
const FAKE: PriceTable = {
  region: 'test',
  currency: 'USD',
  checkedAt: null,
  ec2: { onDemandHourly: { 't3.micro': 0.01 } },
  ebs: { gbMonth: { gp3: 0.1 }, snapshotGbMonth: 0.05 },
  publicIpv4: { hourly: 0.005 },
  rds: { onDemandHourly: { 'db.t3.micro': 0.02 }, storageGbMonth: 0.2, snapshotGbMonth: 0.1 },
  natGateway: { hourly: 0.05 },
  loadBalancer: { albHourly: 0.03, nlbHourly: null },
};

const ec2 = (publicIp: string | null, instanceType = 't3.micro') => ({
  type: 'ec2-instance' as const,
  details: {
    kind: 'ec2-instance' as const,
    instanceType,
    state: 'running',
    availabilityZone: 'ap-south-1a',
    attachedVolumeIds: [],
    rootDeviceType: 'ebs' as const,
    publicIp,
  },
});

describe('estimateMonthlyCost', () => {
  it('EC2: compute plus public IP, 730 h/month', () => {
    expect(estimateMonthlyCost(ec2(null), FAKE)).toBe(7.3);
    expect(estimateMonthlyCost(ec2('1.2.3.4'), FAKE)).toBe(10.95);
  });

  it('returns null instead of guessing when a price is missing', () => {
    expect(estimateMonthlyCost(ec2(null, 'm5.large'), FAKE)).toBeNull();
  });

  it('EBS: size x price per GB-month', () => {
    const vol = {
      type: 'ebs-volume' as const,
      details: {
        kind: 'ebs-volume' as const,
        sizeGiB: 8,
        volumeType: 'gp3',
        availabilityZone: 'ap-south-1a',
        attachedInstanceId: null,
        deleteOnTermination: null,
      },
    };
    expect(estimateMonthlyCost(vol, FAKE)).toBe(0.8);
  });

  it('EIP: billed only when not already counted on an instance', () => {
    const eip = (associatedInstanceId: string | null) => ({
      type: 'elastic-ip' as const,
      details: { kind: 'elastic-ip' as const, allocationId: 'a', publicIp: '1.2.3.4', associatedInstanceId },
    });
    expect(estimateMonthlyCost(eip(null), FAKE)).toBe(3.65);
    expect(estimateMonthlyCost(eip('i-1'), FAKE)).toBe(0);
  });

  it('near-zero types are 0, unsupported types are unknown', () => {
    const generic = { kind: 'generic' as const };
    expect(estimateMonthlyCost({ type: 'lambda-function', details: generic }, FAKE)).toBe(0);
    expect(estimateMonthlyCost({ type: 'unsupported', details: generic }, FAKE)).toBeNull();
  });

  it('the real price table has no invented prices yet', () => {
    expect(estimateMonthlyCost(ec2(null), AP_SOUTH_1_PRICES)).toBeNull();
  });
});

describe('estimateSnapshotMonthlyCost and sumCosts', () => {
  it('computes snapshot cost and totals', () => {
    expect(estimateSnapshotMonthlyCost(8, FAKE)).toBe(0.4);
    expect(sumCosts([1.1, 2.2, 0])).toBe(3.3);
    expect(sumCosts([1, null])).toBeNull();
    expect(sumCosts([])).toBe(0);
  });
});
