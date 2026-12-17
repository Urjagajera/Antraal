import { describe, expect, it } from 'vitest';
import { WAKE_LOCK_DURATION_SECONDS } from './constants';
import {
  acquireWakeLockParams,
  attachExecutionParams,
  buildWakeLock,
  isWakeLockHeld,
  nowEpochSeconds,
  releaseWakeLockParams,
} from './wakeLock';

const T = 1_797_580_800; // 2026-12-18T05:20:00Z

describe('wake lock (rule 7, decision D8)', () => {
  it('builds a lock that expires after the lock duration; TTL comes later', () => {
    const lock = buildWakeLock('demo', T);
    expect(lock.expiresAt).toBe(T + WAKE_LOCK_DURATION_SECONDS);
    expect(lock.ttl).toBeGreaterThan(lock.expiresAt);
    expect(lock.acquiredAt).toBe(new Date(T * 1000).toISOString());
  });

  it('is held until expiresAt, then free', () => {
    const lock = buildWakeLock('demo', T);
    expect(isWakeLockHeld(lock, T + 1)).toBe(true);
    expect(isWakeLockHeld(lock, lock.expiresAt)).toBe(false);
    expect(isWakeLockHeld(null, T)).toBe(false);
  });

  it('acquire: conditional put on expiresAt, never on TTL', () => {
    const p = acquireWakeLockParams('antraal', 'demo', T);
    expect(p.Item).toMatchObject({ PK: 'PROJECT#demo', SK: 'LOCK#WAKE', entity: 'wake-lock' });
    expect(p.ConditionExpression).toBe('attribute_not_exists(PK) OR expiresAt < :now');
    expect(p.ConditionExpression).not.toContain('ttl');
    expect(p.ExpressionAttributeValues).toEqual({ ':now': T });
  });

  it('release and attach only touch our own lock', () => {
    const acquiredAt = new Date(T * 1000).toISOString();
    expect(releaseWakeLockParams('antraal', 'demo', acquiredAt)).toMatchObject({
      Key: { PK: 'PROJECT#demo', SK: 'LOCK#WAKE' },
      ConditionExpression: 'acquiredAt = :acquiredAt',
      ExpressionAttributeValues: { ':acquiredAt': acquiredAt },
    });
    expect(attachExecutionParams('antraal', 'demo', acquiredAt, 'arn:exec').ConditionExpression).toBe('acquiredAt = :acquiredAt');
  });

  it('nowEpochSeconds rounds down to whole seconds', () => {
    expect(nowEpochSeconds(new Date(1500))).toBe(1);
  });
});
