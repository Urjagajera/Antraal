import { WAKE_LOCK_DURATION_SECONDS, WAKE_LOCK_TTL_GRACE_SECONDS } from './constants';
import { SK_WAKE_LOCK, projectPk } from './keys';
import type { WakeLock } from './types';

/**
 * Wake lock (safety rule 7, decision D8): only one wake runs per project.
 *
 * These helpers build the DynamoDB request parameters without depending on the AWS SDK,
 * so they can be unit-tested here and passed straight to PutCommand / DeleteCommand
 * (@aws-sdk/lib-dynamodb) by the wake-link and wake workflow Lambdas.
 *
 * Ownership is decided by `expiresAt` in the condition, never by DynamoDB TTL
 * (TTL deletion can lag up to ~48 hours).
 */

export function nowEpochSeconds(date: Date = new Date()): number {
  return Math.floor(date.getTime() / 1000);
}

export function buildWakeLock(
  projectId: string,
  nowEpoch: number,
  executionArn: string | null = null,
  durationSeconds: number = WAKE_LOCK_DURATION_SECONDS,
): WakeLock {
  const expiresAt = nowEpoch + durationSeconds;
  return {
    projectId,
    executionArn,
    acquiredAt: new Date(nowEpoch * 1000).toISOString(),
    expiresAt,
    ttl: expiresAt + WAKE_LOCK_TTL_GRACE_SECONDS,
  };
}

/** True if someone else's lock is still valid at `nowEpoch`. */
export function isWakeLockHeld(lock: Pick<WakeLock, 'expiresAt'> | null | undefined, nowEpoch: number): boolean {
  return !!lock && lock.expiresAt > nowEpoch;
}

/**
 * PutCommand input that succeeds only if there is no lock or the old one has expired.
 * A ConditionalCheckFailedException means another wake already holds the lock:
 * do not start a second wake, just show its progress.
 */
export function acquireWakeLockParams(
  tableName: string,
  projectId: string,
  nowEpoch: number,
  executionArn: string | null = null,
) {
  const lock = buildWakeLock(projectId, nowEpoch, executionArn);
  return {
    TableName: tableName,
    Item: { PK: projectPk(projectId), SK: SK_WAKE_LOCK, entity: 'wake-lock', ...lock },
    ConditionExpression: 'attribute_not_exists(PK) OR expiresAt < :now',
    ExpressionAttributeValues: { ':now': nowEpoch },
  };
}

/**
 * UpdateCommand input that records the Step Functions execution ARN on a lock we hold.
 * Fails if the lock was taken over (acquiredAt changed).
 */
export function attachExecutionParams(
  tableName: string,
  projectId: string,
  acquiredAt: string,
  executionArn: string,
) {
  return {
    TableName: tableName,
    Key: { PK: projectPk(projectId), SK: SK_WAKE_LOCK },
    UpdateExpression: 'SET executionArn = :arn',
    ConditionExpression: 'acquiredAt = :acquiredAt',
    ExpressionAttributeValues: { ':arn': executionArn, ':acquiredAt': acquiredAt },
  };
}

/**
 * DeleteCommand input that releases the lock only if it is still ours,
 * so a slow, finished wake never deletes a newer wake's lock.
 */
export function releaseWakeLockParams(tableName: string, projectId: string, acquiredAt: string) {
  return {
    TableName: tableName,
    Key: { PK: projectPk(projectId), SK: SK_WAKE_LOCK },
    ConditionExpression: 'acquiredAt = :acquiredAt',
    ExpressionAttributeValues: { ':acquiredAt': acquiredAt },
  };
}
