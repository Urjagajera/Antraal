import { useCallback, useEffect, useState } from 'react';
import type { PlanActionKind, ProgressResponse, ProjectStatus, ResourceCategory, ResourceType, RestorePointKind } from '@antraal/core';

/** Loads data on mount and when deps change; `reload` refetches. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ loading: boolean; data: T | null; error: Error | null }>({
    loading: true,
    data: null,
    error: null,
  });
  const run = useCallback(fn, deps);
  const reload = useCallback(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true, error: null }));
    run().then(
      (data) => !cancelled && setState({ loading: false, data, error: null }),
      (error: Error) => !cancelled && setState({ loading: false, data: null, error }),
    );
    return () => {
      cancelled = true;
    };
  }, [run]);
  useEffect(() => reload(), [reload]);
  return { ...state, reload };
}

/** Costs are always estimates in USD per month; null means "price not filled in yet". */
export function formatCost(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'not priced';
  if (value === 0) return '$0';
  return `$${value.toFixed(2)}`;
}

export const STATUS_LABEL: Record<ProjectStatus, string> = {
  awake: 'Awake',
  sleeping: 'Asleep',
  waking: 'Waking up',
  'sleeping-in-progress': 'Going to sleep',
  error: 'Error',
};

export const TYPE_LABEL: Record<ResourceType, string> = {
  'ec2-instance': 'EC2 instance',
  'ebs-volume': 'EBS volume',
  'elastic-ip': 'Elastic IP',
  'rds-instance': 'RDS database',
  'nat-gateway': 'NAT Gateway',
  'load-balancer': 'Load balancer',
  'lambda-function': 'Lambda function',
  'api-gateway': 'API Gateway',
  's3-bucket': 'S3 bucket',
  'dynamodb-table': 'DynamoDB table',
  unsupported: 'Other',
};

export const CATEGORY_TITLE: Record<ResourceCategory, string> = {
  supported: 'Antraal can put these to sleep',
  'warn-only': 'Cost money while idle — warning only',
  'near-zero': 'Already near ₹0 when idle — left untouched',
  unsupported: 'Not supported yet — left untouched',
};

export const CATEGORY_ORDER: ResourceCategory[] = ['supported', 'warn-only', 'near-zero', 'unsupported'];

export const ACTION_LABEL: Record<PlanActionKind, string> = {
  'ec2-image-and-terminate': 'Save as AMI, then terminate',
  'ebs-covered-by-ami': "Saved inside the instance's AMI",
  'ebs-snapshot-and-delete': 'Snapshot, then delete',
  'eip-record-and-release': 'Record, then release',
  'rds-snapshot-and-delete': 'Snapshot, then delete',
  'warn-only': 'Warning only — not touched',
  'leave-untouched': 'Left untouched',
  unsupported: 'Not supported — not touched',
};

export const RESTORE_LABEL: Record<RestorePointKind, string> = {
  ami: 'AMI',
  'ebs-snapshot': 'EBS snapshot',
  'rds-snapshot': 'DB snapshot',
  'manifest-only': 'Saved record',
  none: '—',
};

/** The link to share. It is served by the API, not by the dashboard's own address. */
export function wakeLinkUrl(apiUrl: string, projectId: string): string {
  return `${apiUrl.trim().replace(/\/+$/, '')}/w/${encodeURIComponent(projectId)}`;
}

/** Headline of the progress page. Only claims success when every planned resource was slept. */
export function sleepSummary(
  executionStatus: ProgressResponse['executionStatus'],
  projectStatus: ProjectStatus,
  slept: number,
  planned: number,
): { text: string; ok: boolean; problem: boolean } {
  switch (executionStatus) {
    case null:
      return { text: 'Not started', ok: false, problem: false };
    case 'RUNNING':
      return { text: 'Working…', ok: false, problem: false };
    case 'SUCCEEDED': {
      if (slept < planned) {
        const n = planned - slept;
        return { text: `Finished with problems: ${n} of ${planned} resources may still be running and costing money.`, ok: false, problem: true };
      }
      if (projectStatus === 'sleeping') return { text: 'Done. Everything is asleep.', ok: true, problem: false };
      return { text: 'This sleep finished. The project has changed since then.', ok: false, problem: false };
    }
    default:
      return { text: `Stopped: ${executionStatus.toLowerCase().replace('_', ' ')}`, ok: false, problem: true };
  }
}

export function resourceTitle(r: { name: string | null; resourceId: string }): string {
  return r.name ?? r.resourceId;
}
