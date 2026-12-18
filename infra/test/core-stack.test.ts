import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { API_ROUTES, SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE } from '@antraal/core';
import { addAntraalStacks } from '../lib/app';

const EMPTY_DIR = '/nonexistent-dashboard-build';
const stacks = addAntraalStacks(new App(), { dashboardDir: EMPTY_DIR });
const template = Template.fromStack(stacks.core);
type Res = { Type: string; Properties?: Record<string, any>; DeletionPolicy?: string };
const resources = Object.entries(template.toJSON().Resources as Record<string, Res>);
const ofType = (type: string) => resources.filter(([, r]) => r.Type === type);
const logicalId = (type: string, prefix: string) => ofType(type).find(([id]) => id.startsWith(prefix))![0];

function policyActions(fnPrefix: string): string[] {
  const roleId = logicalId('AWS::IAM::Role', `${fnPrefix}ServiceRole`);
  const policies = ofType('AWS::IAM::Policy').filter(([, p]) => p.Properties!.Roles.some((r: any) => r.Ref === roleId));
  return policies
    .flatMap(([, p]) => p.Properties!.PolicyDocument.Statement)
    .flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]))
    .sort();
}

describe('AntraalCore: API', () => {
  const routes = ofType('AWS::ApiGatewayV2::Route').map(([, r]) => r.Properties!);

  it('wires every route in the shared API contract, and nothing else', () => {
    expect(routes.map((r) => r.RouteKey).sort()).toEqual(Object.values(API_ROUTES).sort());
  });

  it('keeps only the wake routes public; everything else needs the Cognito JWT', () => {
    for (const r of routes) {
      const isWake = r.RouteKey.startsWith('GET /w/');
      expect(r.AuthorizationType ?? 'NONE', r.RouteKey).toBe(isWake ? 'NONE' : 'JWT');
    }
  });

  it('checks tokens against this user pool and the dashboard app client', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      JwtConfiguration: {
        Audience: [{ Ref: logicalId('AWS::Cognito::UserPoolClient', 'UsersDashboard') }],
        Issuer: { 'Fn::Join': ['', ['https://cognito-idp.ap-south-1.amazonaws.com/', { Ref: logicalId('AWS::Cognito::UserPool', 'Users') }]] },
      },
    });
  });

  it('throttles the API, because the wake routes are public', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    });
  });

  it('allows the authorization header in CORS for the dashboard', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: Match.objectLike({ AllowHeaders: ['authorization', 'content-type'] }),
    });
  });

  it('outputs what the dashboard build and Urja need', () => {
    for (const name of ['ApiUrl', 'WakeLinkBase', 'UserPoolId', 'UserPoolClientId', 'TableName', 'ManifestBucketName']) {
      template.hasOutput(name, {});
    }
  });
});

describe('AntraalCore: Lambdas', () => {
  it('runs the four handlers on Node 22 (arm64) with the table name where needed', () => {
    const fns = ofType('AWS::Lambda::Function').map(([id, r]) => [id, r.Properties!] as const);
    expect(fns).toHaveLength(4);
    for (const [id, p] of fns) {
      expect(p.Runtime, id).toBe('nodejs22.x');
      expect(p.Architectures, id).toEqual(['arm64']);
      const needsTable = !id.startsWith('Discovery');
      expect(Boolean(p.Environment?.Variables?.TABLE_NAME), id).toBe(needsTable);
    }
    template.hasResourceProperties('AWS::Lambda::Function', { Description: Match.stringLikeRegexp('discovery'), Timeout: 60 });
  });

  it('gives each function only the permissions its handler uses', () => {
    expect(policyActions('Discovery')).toEqual([
      'cloudformation:DescribeStacks',
      'cloudformation:ListStackResources',
      'cloudtrail:LookupEvents',
      'ec2:DescribeAddresses',
      'ec2:DescribeInstances',
      'ec2:DescribeVolumes',
      'tag:GetResources',
    ]);
    expect(policyActions('Projects')).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:Scan']);
    expect(policyActions('Planner')).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem']);
    expect(policyActions('WakeLink')).toEqual(['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
  });

  it('grants nothing destructive and no wildcard actions (those belong to the workflows only)', () => {
    const all = ofType('AWS::IAM::Policy').flatMap(([, p]) =>
      p.Properties!.PolicyDocument.Statement.flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action])),
    );
    for (const action of all) {
      expect(action).not.toMatch(/\*|Terminate|Delete(?!Item)|Release|Deregister|RunInstances|CreateImage/);
    }
  });

  it('keeps logs for two weeks instead of forever', () => {
    for (const [, lg] of ofType('AWS::Logs::LogGroup')) expect(lg.Properties!.RetentionInDays).toBe(14);
  });
});

describe('AntraalCore: data and auth', () => {
  it('creates the single table from CLAUDE.md §7 and keeps it if the stack is deleted', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        TableName: 'antraal',
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'SK', KeyType: 'RANGE' },
        ],
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      }),
    });
  });

  it('keeps manifests private, versioned, HTTPS-only and retained', () => {
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]) },
    });
  });

  it('uses an email-only, admin-created user pool on the free Lite plan', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolTier: 'LITE',
      UsernameAttributes: ['email'],
      AdminCreateUserConfig: Match.objectLike({ AllowAdminCreateUserOnly: true }),
    });
  });

  it('gives the dashboard a public SRP client with no secret and no OAuth', () => {
    const [, client] = ofType('AWS::Cognito::UserPoolClient')[0]!;
    expect(client.Properties!.GenerateSecret).toBe(false);
    expect(client.Properties!.ExplicitAuthFlows.sort()).toEqual(['ALLOW_REFRESH_TOKEN_AUTH', 'ALLOW_USER_SRP_AUTH']);
    expect(client.Properties!.AllowedOAuthFlows).toBeUndefined();
    expect(client.Properties!.PreventUserExistenceErrors).toBe('ENABLED');
  });

  it('creates the admin user only when adminEmail is passed at deploy time', () => {
    template.resourceCountIs('AWS::Cognito::UserPoolUser', 0);
    const app = new App({ context: { adminEmail: 'admin@example.com' } });
    const withAdmin = Template.fromStack(addAntraalStacks(app, { dashboardDir: EMPTY_DIR }).core);
    withAdmin.hasResource('AWS::Cognito::UserPoolUser', {
      DeletionPolicy: 'Retain',
      Properties: { UserPoolId: Match.anyValue(), Username: 'admin@example.com', DesiredDeliveryMediums: ['EMAIL'], UserAttributes: Match.anyValue() },
    });
  });
});

describe('AntraalCore: safety rule 4', () => {
  it('tags every taggable resource antraal:system=true', () => {
    const tag = { Key: SYSTEM_TAG_KEY, Value: SYSTEM_TAG_VALUE };
    for (const type of ['AWS::Lambda::Function', 'AWS::DynamoDB::Table', 'AWS::S3::Bucket', 'AWS::IAM::Role', 'AWS::Logs::LogGroup']) {
      for (const [id, r] of ofType(type)) expect(r.Properties!.Tags, `${type} ${id}`).toContainEqual(tag);
    }
    const [, pool] = ofType('AWS::Cognito::UserPool')[0]!;
    expect(pool.Properties!.UserPoolTags).toEqual({ [SYSTEM_TAG_KEY]: SYSTEM_TAG_VALUE });
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', { Tags: { [SYSTEM_TAG_KEY]: SYSTEM_TAG_VALUE } });
  });
});
