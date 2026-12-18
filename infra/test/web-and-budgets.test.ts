import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE } from '@antraal/core';
import { addAntraalStacks } from '../lib/app';

const EMPTY_DIR = '/nonexistent-dashboard-build';

describe('AntraalWeb', () => {
  const stacks = addAntraalStacks(new App(), { dashboardDir: EMPTY_DIR });
  const template = Template.fromStack(stacks.web);

  it('keeps the dashboard bucket private; only CloudFront reads it (OAC)', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      Tags: Match.arrayWith([{ Key: SYSTEM_TAG_KEY, Value: SYSTEM_TAG_VALUE }]),
    });
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
  });

  it('serves index.html for deep links (SPA fallback) over HTTPS', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
        PriceClass: 'PriceClass_200',
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'redirect-to-https' }),
        CustomErrorResponses: [
          { ErrorCode: 403, ResponseCode: 200, ResponsePagePath: '/index.html', ErrorCachingMinTTL: 0 },
          { ErrorCode: 404, ResponseCode: 200, ResponsePagePath: '/index.html', ErrorCachingMinTTL: 0 },
        ],
      }),
    });
  });

  it('warns instead of deploying an empty site when there is no build', () => {
    template.resourceCountIs('Custom::CDKBucketDeployment', 0);
    Annotations.fromStack(stacks.web).hasWarning('*', Match.stringLikeRegexp('No dashboard build'));
  });

  it('uploads the build and invalidates CloudFront when there is one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Antraal</title>');
    const built = Template.fromStack(addAntraalStacks(new App(), { dashboardDir: dir }).web);
    built.hasResourceProperties('Custom::CDKBucketDeployment', { DistributionPaths: ['/*'] });
  });

  it('does not depend on AntraalCore, so the two deploy separately', () => {
    expect(stacks.web.dependencies).toHaveLength(0);
  });
});

describe('AntraalBudgets', () => {
  it('is only created when budgetEmail is passed at deploy time', () => {
    expect(addAntraalStacks(new App(), { dashboardDir: EMPTY_DIR }).budgets).toBeNull();
  });

  it('emails at $1 and $5 actual spend, and when the month is forecast over $5', () => {
    const app = new App({ context: { budgetEmail: 'alerts@example.com' } });
    const template = Template.fromStack(addAntraalStacks(app, { dashboardDir: EMPTY_DIR }).budgets!);
    const subscribers = [{ SubscriptionType: 'EMAIL', Address: 'alerts@example.com' }];
    const alert = (type: string, threshold: number) => ({
      Notification: { NotificationType: type, ComparisonOperator: 'GREATER_THAN', Threshold: threshold, ThresholdType: 'ABSOLUTE_VALUE' },
      Subscribers: subscribers,
    });
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { BudgetName: 'antraal-hackathon', BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: 5, Unit: 'USD' } },
      NotificationsWithSubscribers: [alert('ACTUAL', 1), alert('ACTUAL', 5), alert('FORECASTED', 5)],
    });
  });
});
