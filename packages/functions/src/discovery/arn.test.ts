import { describe, expect, it } from 'vitest';
import { accountIdFromArn, buildArn, parseArn } from './arn';

describe('parseArn', () => {
  it.each([
    ['arn:aws:ec2:ap-south-1:123456789012:instance/i-1', 'AWS::EC2::Instance', 'i-1'],
    ['arn:aws:ec2:ap-south-1:123456789012:volume/vol-1', 'AWS::EC2::Volume', 'vol-1'],
    ['arn:aws:ec2:ap-south-1:123456789012:elastic-ip/eipalloc-1', 'AWS::EC2::EIP', 'eipalloc-1'],
    ['arn:aws:ec2:ap-south-1:123456789012:natgateway/nat-1', 'AWS::EC2::NatGateway', 'nat-1'],
    ['arn:aws:rds:ap-south-1:123456789012:db:mydb', 'AWS::RDS::DBInstance', 'mydb'],
    ['arn:aws:lambda:ap-south-1:123456789012:function:notes-fn', 'AWS::Lambda::Function', 'notes-fn'],
    ['arn:aws:dynamodb:ap-south-1:123456789012:table/notes', 'AWS::DynamoDB::Table', 'notes'],
    ['arn:aws:s3:::my-bucket', 'AWS::S3::Bucket', 'my-bucket'],
    ['arn:aws:apigateway:ap-south-1::/restapis/abc123', 'AWS::ApiGateway::RestApi', 'abc123'],
    ['arn:aws:apigateway:ap-south-1::/apis/xyz789', 'AWS::ApiGatewayV2::Api', 'xyz789'],
  ])('%s', (arn, awsType, resourceId) => {
    expect(parseArn(arn)).toEqual({ awsType, resourceId, arn });
  });

  it('load balancers keep the ARN as ID; ALB/NLB are v2', () => {
    const alb = 'arn:aws:elasticloadbalancing:ap-south-1:123456789012:loadbalancer/app/web/abc';
    expect(parseArn(alb)).toEqual({ awsType: 'AWS::ElasticLoadBalancingV2::LoadBalancer', resourceId: alb, arn: alb });
  });

  it('unknown kinds stay visible with a readable type', () => {
    const arn = 'arn:aws:sqs:ap-south-1:123456789012:queue1';
    expect(parseArn(arn)).toEqual({ awsType: 'sqs:queue1', resourceId: arn, arn });
    const stage = 'arn:aws:apigateway:ap-south-1::/restapis/abc/stages/prod';
    expect(parseArn(stage).resourceId).toBe(stage);
  });
});

describe('buildArn', () => {
  it('builds ARNs for tag lookups and round-trips through parseArn', () => {
    const arn = buildArn('AWS::Lambda::Function', 'notes-fn', 'ap-south-1', '123456789012')!;
    expect(parseArn(arn).resourceId).toBe('notes-fn');
    expect(buildArn('AWS::S3::Bucket', 'b', 'ap-south-1', '1')).toBe('arn:aws:s3:::b');
  });

  it('returns null when an ARN cannot be built, and passes ARNs through', () => {
    expect(buildArn('AWS::EC2::EIP', '13.0.0.1', 'ap-south-1', '1')).toBeNull();
    expect(buildArn('AWS::SQS::Queue', 'q', 'ap-south-1', '1')).toBeNull();
    expect(buildArn('AWS::Lambda::Function', 'arn:aws:lambda:x', 'ap-south-1', '1')).toBe('arn:aws:lambda:x');
  });
});

describe('accountIdFromArn', () => {
  it('reads the account from a Lambda ARN', () => {
    expect(accountIdFromArn('arn:aws:lambda:ap-south-1:123456789012:function:discovery')).toBe('123456789012');
    expect(() => accountIdFromArn('nope')).toThrow();
  });
});
