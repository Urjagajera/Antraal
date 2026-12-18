/** Region Antraal runs in and manages (CLAUDE.md §6). */
export const REGION = 'ap-south-1';

/** Default name of the single DynamoDB table (CLAUDE.md §7). */
export const DEFAULT_TABLE_NAME = 'antraal';

/**
 * Every Antraal resource carries this tag. Discovery and every action must
 * skip anything that has it (safety rule 4).
 */
export const SYSTEM_TAG_KEY = 'antraal:system';
export const SYSTEM_TAG_VALUE = 'true';

/** Added to resources Antraal recreates on wake (CLAUDE.md §8). */
export const MANAGED_TAG_KEY = 'antraal:managed';
export const MANAGED_TAG_VALUE = 'true';

/** Tag that records which Antraal project a recreated resource belongs to. */
export const PROJECT_TAG_KEY = 'antraal:project';

/** Set by AWS on instances launched by an Auto Scaling group. */
export const ASG_TAG_KEY = 'aws:autoscaling:groupName';

/**
 * How long a wake lock is valid before another wake may take it over.
 * A wake from AMI normally takes ~3-5 minutes; 20 minutes leaves headroom
 * for slow status checks without blocking the project forever.
 */
export const WAKE_LOCK_DURATION_SECONDS = 20 * 60;

/** Extra time after expiry before DynamoDB TTL may delete the lock item (cleanup only). */
export const WAKE_LOCK_TTL_GRACE_SECONDS = 24 * 60 * 60;

/** Hours in a month used for monthly cost estimates (AWS pricing pages use 730). */
export const HOURS_PER_MONTH = 730;
