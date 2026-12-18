import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Annotations, CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

/** Where `npm run build:web` writes the dashboard. */
export const DEFAULT_DASHBOARD_DIR = fileURLToPath(new URL('../../packages/web/dist/', import.meta.url));

export interface AntraalWebProps extends StackProps {
  /** Built dashboard folder. If it has no index.html, only the bucket and CDN are deployed. */
  dashboardDir?: string;
}

/**
 * The dashboard (decision D2): a private S3 bucket that only CloudFront can read (OAC).
 * It has no references to AntraalCore, so the two stacks deploy independently; the API URL
 * and Cognito IDs are baked into the build by scripts/build-dashboard.mjs.
 */
export class AntraalWebStack extends Stack {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: AntraalWebProps = {}) {
    super(scope, id, props);

    this.bucket = new s3.Bucket(this, 'Dashboard', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Only a build artifact lives here, so it can go with the stack.
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    this.distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: 'Antraal dashboard',
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
      },
      // SPA fallback: deep links like /projects/abc are routed by React, not S3.
      errorResponses: [403, 404].map((httpStatus) => ({
        httpStatus,
        responseHttpStatus: 200,
        responsePagePath: '/index.html',
        ttl: Duration.seconds(0),
      })),
      // Includes edge locations in India; PRICE_CLASS_100 is North America and Europe only.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    });

    const dashboardDir = props.dashboardDir ?? DEFAULT_DASHBOARD_DIR;
    if (existsSync(join(dashboardDir, 'index.html'))) {
      new BucketDeployment(this, 'DeployDashboard', {
        sources: [Source.asset(dashboardDir)],
        destinationBucket: this.bucket,
        distribution: this.distribution,
        distributionPaths: ['/*'],
        memoryLimit: 256,
      });
    } else {
      Annotations.of(this).addWarningV2(
        'antraal:no-dashboard-build',
        `No dashboard build in ${dashboardDir}. Run "npm run build:dashboard -w @antraal/infra" first, or the site will be empty.`,
      );
    }

    new CfnOutput(this, 'DashboardUrl', { value: `https://${this.distribution.distributionDomainName}` });
    new CfnOutput(this, 'DashboardBucketName', { value: this.bucket.bucketName });
    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
  }
}
