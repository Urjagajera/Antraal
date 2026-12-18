import { describe, expect, it } from 'vitest';
import { isTemporary } from './auth/cognito';
import { sleepSummary, wakeLinkUrl } from './lib';

describe('wakeLinkUrl', () => {
  it('is a full URL on the API address, with or without a trailing slash', () => {
    expect(wakeLinkUrl('https://abc.execute-api.ap-south-1.amazonaws.com/', 'p1')).toBe('https://abc.execute-api.ap-south-1.amazonaws.com/w/p1');
    expect(wakeLinkUrl('https://api.test', 'p1')).toBe('https://api.test/w/p1');
  });
});

describe('sleepSummary', () => {
  it('claims success only when every resource was slept and the project is asleep', () => {
    expect(sleepSummary('SUCCEEDED', 'sleeping', 3, 3)).toMatchObject({ ok: true, text: 'Done. Everything is asleep.' });
    expect(sleepSummary('SUCCEEDED', 'sleeping', 2, 3)).toMatchObject({ ok: false, problem: true });
    expect(sleepSummary('SUCCEEDED', 'sleeping', 2, 3).text).toContain('1 of 3');
    expect(sleepSummary('SUCCEEDED', 'awake', 3, 3).ok).toBe(false);
    expect(sleepSummary('TIMED_OUT', 'error', 1, 3)).toMatchObject({ problem: true, text: 'Stopped: timed out' });
  });
});

describe('isTemporary', () => {
  it('a dropped connection is not a sign-out, a rejected token is', () => {
    expect(isTemporary({ code: 'NetworkError' })).toBe(true);
    expect(isTemporary({ code: 'NotAuthorizedException' })).toBe(false);
    expect(isTemporary(new Error('Local storage is missing an ID Token'))).toBe(false);
    expect(isTemporary(null)).toBe(false);
  });
});
