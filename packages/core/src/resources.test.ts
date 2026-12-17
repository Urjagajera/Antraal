import { describe, expect, it } from 'vitest';
import {
  categoryOf,
  isSupported,
  isSystemResource,
  resourceTypeFromAwsType,
  tagsToMap,
} from './resources';

describe('resource matrix (CLAUDE.md §4)', () => {
  it('maps AWS types, unknown ones to unsupported', () => {
    expect(resourceTypeFromAwsType('AWS::EC2::Instance')).toBe('ec2-instance');
    expect(resourceTypeFromAwsType('AWS::EC2::EIP')).toBe('elastic-ip');
    expect(resourceTypeFromAwsType('AWS::SQS::Queue')).toBe('unsupported');
  });

  it('puts each type in the right category', () => {
    expect(categoryOf('ec2-instance')).toBe('supported');
    expect(categoryOf('ebs-volume')).toBe('supported');
    expect(categoryOf('elastic-ip')).toBe('supported');
    expect(categoryOf('nat-gateway')).toBe('warn-only');
    expect(categoryOf('load-balancer')).toBe('warn-only');
    expect(categoryOf('lambda-function')).toBe('near-zero');
    expect(categoryOf('dynamodb-table')).toBe('near-zero');
    expect(categoryOf('unsupported')).toBe('unsupported');
  });

  it('does not claim RDS support until the stretch is done', () => {
    expect(isSupported('rds-instance')).toBe(false);
  });
});

describe('isSystemResource (safety rule 4)', () => {
  it('detects the antraal:system tag in SDK lists and maps', () => {
    expect(isSystemResource([{ Key: 'antraal:system', Value: 'true' }])).toBe(true);
    expect(isSystemResource({ 'antraal:system': 'true' })).toBe(true);
  });

  it('ignores other values and missing tags', () => {
    expect(isSystemResource([{ Key: 'antraal:system', Value: 'false' }])).toBe(false);
    expect(isSystemResource({ Name: 'demo' })).toBe(false);
    expect(isSystemResource(undefined)).toBe(false);
    expect(isSystemResource([])).toBe(false);
  });
});

describe('tagsToMap', () => {
  it('converts SDK tag lists and drops keyless entries', () => {
    expect(tagsToMap([{ Key: 'a', Value: '1' }, { Value: 'x' }, { Key: 'b' }])).toEqual({
      a: '1',
      b: '',
    });
  });
});
