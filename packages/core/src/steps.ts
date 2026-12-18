import type { PlanActionKind } from './types';

/**
 * Step names the sleep workflow reports per resource (in audit entries and the progress API).
 * Shared so the workflow (Krisha) and the progress page (Urja) use the same words.
 */
export const SLEEP_STEPS = ['save-config', 'create-restore-point', 'restore-point-ready', 'delete'] as const;
export type SleepStep = (typeof SLEEP_STEPS)[number];

export const SLEEP_STEP_LABEL: Record<SleepStep, string> = {
  'save-config': 'Save configuration',
  'create-restore-point': 'Create restore point',
  'restore-point-ready': 'Restore point confirmed',
  delete: 'Delete / release',
};

/** The steps each destructive action goes through, in order. Non-destructive actions have none. */
export function stepsForAction(kind: PlanActionKind): SleepStep[] {
  switch (kind) {
    case 'ec2-image-and-terminate':
    case 'ebs-snapshot-and-delete':
    case 'rds-snapshot-and-delete':
      return ['save-config', 'create-restore-point', 'restore-point-ready', 'delete'];
    case 'eip-record-and-release':
      return ['save-config', 'delete'];
    default:
      return [];
  }
}

/** Typical time from wake link click to app answering (AMI relaunch + boot + health check). */
export const EXPECTED_WAKE_SECONDS = 180;

/** Audit `actor` values. The progress API reads the sleep workflow's per-step entries by this actor. */
export const SLEEP_WORKFLOW_ACTOR = 'workflow:sleep';
export const WAKE_WORKFLOW_ACTOR = 'workflow:wake';
