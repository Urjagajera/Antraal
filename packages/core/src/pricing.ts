import { HOURS_PER_MONTH } from './constants';
import { categoryOf } from './resources';
import type { Resource } from './types';
import apSouth1 from '../pricing/ap-south-1.json';

/** Shape of pricing/<region>.json. Every price may be null until a human fills it in. */
export interface PriceTable {
  region: string;
  currency: string;
  checkedAt: string | null;
  ec2: { onDemandHourly: Record<string, number | null> };
  ebs: { gbMonth: Record<string, number | null>; snapshotGbMonth: number | null };
  publicIpv4: { hourly: number | null };
  rds: {
    onDemandHourly: Record<string, number | null>;
    storageGbMonth: number | null;
    snapshotGbMonth: number | null;
  };
  natGateway: { hourly: number | null };
  loadBalancer: { albHourly: number | null; nlbHourly: number | null };
}

export const AP_SOUTH_1_PRICES: PriceTable = apSouth1 as PriceTable;

function monthly(hourly: number | null | undefined): number | null {
  return hourly == null ? null : round(hourly * HOURS_PER_MONTH);
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Estimated monthly cost of a resource while it is running, in USD.
 * Returns null when a needed price is missing (never guesses).
 * 'near-zero' resources return 0: they cost ~nothing when idle (shown as "near ₹0").
 *
 * EC2 includes its public IPv4 address but not its attached volumes
 * (volumes are separate resources with their own estimate).
 */
export function estimateMonthlyCost(
  resource: Pick<Resource, 'type' | 'details'>,
  prices: PriceTable = AP_SOUTH_1_PRICES,
): number | null {
  const d = resource.details;
  switch (resource.type) {
    case 'ec2-instance': {
      if (d.kind !== 'ec2-instance') return null;
      // AWS does not charge compute for a stopped instance (its disks and public IP still cost).
      const compute = d.state === 'stopped' ? 0 : monthly(prices.ec2.onDemandHourly[d.instanceType]);
      if (compute == null) return null;
      if (!d.publicIp) return compute;
      const ip = monthly(prices.publicIpv4.hourly);
      return ip == null ? null : round(compute + ip);
    }
    case 'ebs-volume': {
      if (d.kind !== 'ebs-volume') return null;
      const perGb = prices.ebs.gbMonth[d.volumeType];
      return perGb == null ? null : round(perGb * d.sizeGiB);
    }
    case 'elastic-ip': {
      if (d.kind !== 'elastic-ip') return null;
      // An EIP associated with an instance is already counted in that instance's public IP.
      if (d.associatedInstanceId) return 0;
      return monthly(prices.publicIpv4.hourly);
    }
    case 'rds-instance': {
      if (d.kind !== 'rds-instance') return null;
      const compute = monthly(prices.rds.onDemandHourly[d.instanceClass]);
      const storage = prices.rds.storageGbMonth;
      if (compute == null || storage == null) return null;
      return round(compute * (d.multiAz ? 2 : 1) + storage * d.allocatedStorageGiB);
    }
    case 'nat-gateway':
      return monthly(prices.natGateway.hourly);
    case 'load-balancer':
      return monthly(prices.loadBalancer.albHourly);
    default:
      return categoryOf(resource.type) === 'near-zero' ? 0 : null;
  }
}

/**
 * Estimated monthly cost of keeping a snapshot (EBS snapshot or AMI) of this many GiB.
 * Uses the full volume size, so it is an upper bound: snapshots only store used blocks.
 */
export function estimateSnapshotMonthlyCost(
  sizeGiB: number,
  prices: PriceTable = AP_SOUTH_1_PRICES,
): number | null {
  const perGb = prices.ebs.snapshotGbMonth;
  return perGb == null ? null : round(perGb * sizeGiB);
}

/** Sums estimates; returns null if any value is null (an unknown price makes the total unknown). */
export function sumCosts(values: ReadonlyArray<number | null>): number | null {
  let total = 0;
  for (const v of values) {
    if (v == null) return null;
    total += v;
  }
  return round(total);
}
