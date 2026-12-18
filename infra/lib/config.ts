import { DEFAULT_TABLE_NAME, REGION, SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE } from '@antraal/core';

export { DEFAULT_TABLE_NAME, REGION, SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE };

export const STACK_NAMES = {
  core: 'AntraalCore',
  web: 'AntraalWeb',
  budgets: 'AntraalBudgets',
} as const;

/**
 * Account-wide limit for the HTTP API. The wake routes are public, so this caps how many
 * Lambda invocations a flood of visits can cause (the wake lock already stops double wakes).
 */
export const API_THROTTLE = { rateLimit: 20, burstLimit: 40 } as const;

/** Name of the SleepProject state machine; the planner names executions `sleep-<projectId>-<planId>`. */
export const SLEEP_STATE_MACHINE_NAME = 'antraal-sleep-project';

/** How often SleepProject asks whether an AMI or snapshot is ready. */
export const SLEEP_POLL_SECONDS = 30;

/**
 * Step Functions retries per workflow step. Must equal MAX_STEP_RETRIES in
 * packages/workflows/src/sleep/errors.ts (the workflow tests check), so the last attempt
 * records a failure instead of throwing.
 */
export const WORKFLOW_STEP_RETRIES = 2;

/** Name of the WakeProject state machine; the wake link names executions `wake-<projectId>-<epoch>`. */
export const WAKE_STATE_MACHINE_NAME = 'antraal-wake-project';

/** How often WakeProject asks whether the new instance is running and the app answers. */
export const WAKE_POLL_SECONDS = 10;
