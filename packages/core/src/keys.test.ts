import { describe, expect, it } from 'vitest';
import {
  SK_META,
  SK_WAKE_LOCK,
  auditSk,
  manifestSk,
  parseSk,
  planSk,
  projectIdFromPk,
  projectPk,
  resourceSk,
} from './keys';

describe('projectPk', () => {
  it('builds and parses back', () => {
    expect(projectPk('p1')).toBe('PROJECT#p1');
    expect(projectIdFromPk('PROJECT#p1')).toBe('p1');
  });

  it('rejects empty IDs and IDs containing #', () => {
    expect(() => projectPk('')).toThrow();
    expect(() => projectPk('a#b')).toThrow();
    expect(() => projectIdFromPk('USER#x')).toThrow();
  });
});

describe('sort keys', () => {
  it('round-trips every entity', () => {
    expect(parseSk(SK_META)).toEqual({ entity: 'project' });
    expect(parseSk(SK_WAKE_LOCK)).toEqual({ entity: 'wake-lock' });
    expect(parseSk(resourceSk('ec2-instance', 'i-0abc'))).toEqual({
      entity: 'resource',
      resourceType: 'ec2-instance',
      resourceId: 'i-0abc',
    });
    expect(parseSk(planSk('plan1'))).toEqual({ entity: 'plan', planId: 'plan1' });
    expect(parseSk(manifestSk('vol-1'))).toEqual({ entity: 'manifest', resourceId: 'vol-1' });
    expect(parseSk(auditSk('2026-12-18T07:30:00.000Z', 'u1'))).toEqual({
      entity: 'audit',
      timestamp: '2026-12-18T07:30:00.000Z',
      auditId: 'u1',
    });
  });

  it('keeps ARNs as resource IDs (they contain : and / but no #)', () => {
    const arn = 'arn:aws:lambda:ap-south-1:123456789012:function:demo/fn';
    expect(parseSk(resourceSk('lambda-function', arn))).toMatchObject({ resourceId: arn });
  });

  it('audit keys sort by time', () => {
    const a = auditSk('2026-12-18T07:30:00.000Z', 'z');
    const b = auditSk('2026-12-18T07:31:00.000Z', 'a');
    expect([b, a].sort()).toEqual([a, b]);
  });

  it('rejects bad input', () => {
    expect(() => auditSk('not-a-date', 'u1')).toThrow();
    expect(() => resourceSk('ec2-instance', '')).toThrow();
    expect(() => parseSk('SOMETHING#else')).toThrow();
    expect(() => parseSk('RES#ec2-instance')).toThrow();
  });
});
