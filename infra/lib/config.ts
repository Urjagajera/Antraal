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
