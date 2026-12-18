import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CorsHttpMethod, HttpApi, HttpMethod, type HttpStage } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { API_ROUTES } from '@antraal/core';
import { API_THROTTLE, DEFAULT_TABLE_NAME } from './config';
import { antraalFunction } from './node-function';
import { SleepWorkflow } from './sleep-workflow';
import { WakeWorkflow } from './wake-workflow';

const FUNCTIONS_SRC = fileURLToPath(new URL('../../packages/functions/src/', import.meta.url));

export interface AntraalCoreProps extends StackProps {
  /**
   * Email of the one dashboard admin. If given, Cognito creates the user and emails a
   * temporary password. Pass it at deploy time (-c adminEmail=...), never commit it.
   */
  adminEmail?: string;
}

type FunctionName = 'discovery' | 'projects' | 'planner' | 'wakeLink';

/**
 * Antraal's backend (CLAUDE.md §6): the single DynamoDB table, the manifests bucket, Cognito
 * for the dashboard, the HTTP API in front of Urja's Lambdas in packages/functions, and the
 * SleepProject and WakeProject workflows (lib/sleep-workflow.ts, lib/wake-workflow.ts).
 */
export class AntraalCoreStack extends Stack {
  readonly table: dynamodb.Table;
  readonly manifestBucket: s3.Bucket;
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  readonly api: HttpApi;
  readonly stage: HttpStage;
  readonly functions: Record<FunctionName, NodejsFunction>;
  readonly sleep: SleepWorkflow;
  readonly wake: WakeWorkflow;

  constructor(scope: Construct, id: string, props: AntraalCoreProps = {}) {
    super(scope, id, props);

    // --- Data -------------------------------------------------------------------------------
    // Retained on stack delete: it holds the plans and manifests needed to wake sleeping projects.
    this.table = new dynamodb.Table(this, 'Table', {
      tableName: DEFAULT_TABLE_NAME,
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      // Only cleans up expired wake locks; never used to decide who owns a lock (D8).
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.manifestBucket = new s3.Bucket(this, 'Manifests', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // --- Auth: one admin per deployment, no self sign-up (decision D4) ----------------------
    this.userPool = new cognito.UserPool(this, 'Users', {
      userPoolName: 'antraal-admins',
      featurePlan: cognito.FeaturePlan.LITE,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      userInvitation: {
        emailSubject: 'Your Antraal dashboard sign-in',
        emailBody:
          'Sign in to your Antraal dashboard with {username} and the temporary password {####} . You will choose a new password the first time.',
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.userPoolClient = this.userPool.addClient('Dashboard', {
      userPoolClientName: 'antraal-dashboard',
      generateSecret: false,
      authFlows: { userSrp: true },
      disableOAuth: true,
      preventUserExistenceErrors: true,
    });
    if (props.adminEmail) {
      // Retained: a later deploy without -c adminEmail must not delete the admin's login.
      // So pass adminEmail on the first deploy only; passing it again would try to create
      // the same user twice.
      const admin = new cognito.CfnUserPoolUser(this, 'Admin', {
        userPoolId: this.userPool.userPoolId,
        username: props.adminEmail,
        userAttributes: [
          { name: 'email', value: props.adminEmail },
          { name: 'email_verified', value: 'true' },
        ],
        desiredDeliveryMediums: ['EMAIL'],
      });
      admin.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }

    // --- Lambdas ------------------------------------------------------------------------------
    const tableEnv = { TABLE_NAME: this.table.tableName };
    this.functions = {
      discovery: this.handler('Discovery', 'discovery', {
        description: 'POST /discovery: finds one project\'s resources (read-only)',
        timeout: Duration.seconds(60), // CloudTrail lookups are slow
        memorySize: 512,
      }),
      projects: this.handler('Projects', 'projects', {
        description: 'Projects, audit log and sleep progress',
        environment: tableEnv,
      }),
      planner: this.handler('Planner', 'planner', {
        description: 'Builds and approves sleep plans',
        timeout: Duration.seconds(30), // re-reads EC2 before planning
        environment: tableEnv,
      }),
      wakeLink: this.handler('WakeLink', 'wake-link', {
        description: 'Public wake link and wake page',
        timeout: Duration.seconds(10),
        environment: tableEnv,
      }),
    };

    // Least privilege, matching what each handler actually calls (docs/sync/urja.md).
    this.functions.discovery.addToRolePolicy(
      new iam.PolicyStatement({
        // Describe/List/Get calls do not support resource-level permissions.
        actions: [
          'cloudformation:DescribeStacks',
          'cloudformation:ListStackResources',
          'tag:GetResources',
          'cloudtrail:LookupEvents',
          'ec2:DescribeInstances',
          'ec2:DescribeVolumes',
          'ec2:DescribeAddresses',
        ],
        resources: ['*'],
      }),
    );
    this.allowTable(this.functions.projects, ['Scan', 'Query', 'GetItem', 'PutItem', 'BatchWriteItem']);
    // approve uses TransactWriteItems with Update entries, which needs UpdateItem.
    // BatchWriteItem: planning refreshes the project's resources (discovery/refresh.ts).
    this.allowTable(this.functions.planner, ['Query', 'GetItem', 'PutItem', 'UpdateItem', 'BatchWriteItem']);
    this.functions.planner.addToRolePolicy(
      new iam.PolicyStatement({
        // Planning re-reads EC2, so a woken instance (new ID) can be put to sleep again.
        actions: ['ec2:DescribeInstances', 'ec2:DescribeVolumes', 'ec2:DescribeAddresses'],
        resources: ['*'],
      }),
    );
    this.allowTable(this.functions.wakeLink, ['GetItem', 'PutItem', 'UpdateItem', 'DeleteItem']);

    // --- Workflows ----------------------------------------------------------------------------
    this.sleep = new SleepWorkflow(this, 'SleepWorkflow', { table: this.table, manifestBucket: this.manifestBucket });
    // Approve starts SleepProject; the projects route shows how the execution is going.
    this.functions.planner.addEnvironment('SLEEP_STATE_MACHINE_ARN', this.sleep.stateMachine.stateMachineArn);
    this.sleep.stateMachine.grantStartExecution(this.functions.planner);
    this.functions.projects.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['states:DescribeExecution'], resources: [this.sleep.executionArnPattern()] }),
    );
    // The wake link takes the lock, sets 'waking' and starts WakeProject.
    this.wake = new WakeWorkflow(this, 'WakeWorkflow', { table: this.table, manifestBucket: this.manifestBucket });
    this.functions.wakeLink.addEnvironment('WAKE_STATE_MACHINE_ARN', this.wake.stateMachine.stateMachineArn);
    this.wake.stateMachine.grantStartExecution(this.functions.wakeLink);

    // --- HTTP API -----------------------------------------------------------------------------
    this.api = new HttpApi(this, 'Api', {
      apiName: 'antraal',
      description: 'Antraal dashboard API and public wake links',
      createDefaultStage: false,
      // '*' is safe here: dashboard calls carry a bearer token the browser never sends on its
      // own (no cookies), and the wake routes are public anyway. It also lets the CloudFront
      // dashboard and `npm run dev` on localhost call the same API.
      corsPreflight: {
        allowOrigins: ['*'],
        allowHeaders: ['authorization', 'content-type'],
        allowMethods: [CorsHttpMethod.GET, CorsHttpMethod.POST, CorsHttpMethod.OPTIONS],
        maxAge: Duration.hours(1),
      },
    });
    this.stage = this.api.addStage('DefaultStage', {
      stageName: '$default',
      autoDeploy: true,
      throttle: API_THROTTLE,
    });

    const authorizer = new HttpUserPoolAuthorizer('Cognito', this.userPool, {
      userPoolClients: [this.userPoolClient],
    });
    const integrations = Object.fromEntries(
      Object.entries(this.functions).map(([name, fn]) => [name, new HttpLambdaIntegration(`${name}Integration`, fn)]),
    ) as Record<FunctionName, HttpLambdaIntegration>;

    // Every route in the shared contract must be wired here: the Record type makes a new
    // route in packages/core/src/api.ts a compile error until it is added.
    const routes: Record<keyof typeof API_ROUTES, { fn: FunctionName; public?: true }> = {
      listProjects: { fn: 'projects' },
      createProject: { fn: 'projects' },
      getProject: { fn: 'projects' },
      listAudit: { fn: 'projects' },
      getProgress: { fn: 'projects' },
      runDiscovery: { fn: 'discovery' },
      createPlan: { fn: 'planner' },
      getPlan: { fn: 'planner' },
      approvePlan: { fn: 'planner' },
      wakeLink: { fn: 'wakeLink', public: true },
      wakeStatus: { fn: 'wakeLink', public: true },
    };
    for (const [key, target] of Object.entries(routes) as Array<[keyof typeof API_ROUTES, (typeof routes)[keyof typeof API_ROUTES]]>) {
      const [method, path] = API_ROUTES[key].split(' ') as [keyof typeof HttpMethod, string];
      this.api.addRoutes({
        path,
        methods: [HttpMethod[method]],
        integration: integrations[target.fn],
        ...(target.public ? {} : { authorizer }),
      });
    }

    // --- Outputs (docs/sync/krisha.md "Deployed values"; scripts/build-dashboard.mjs reads them)
    new CfnOutput(this, 'ApiUrl', { value: this.stage.url });
    new CfnOutput(this, 'WakeLinkBase', { value: `${this.stage.url}w/` });
    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'UserPoolClientId', { value: this.userPoolClient.userPoolClientId });
    new CfnOutput(this, 'TableName', { value: this.table.tableName });
    new CfnOutput(this, 'ManifestBucketName', { value: this.manifestBucket.bucketName });
    new CfnOutput(this, 'Region', { value: this.region });
    new CfnOutput(this, 'SleepStateMachineArn', { value: this.sleep.stateMachine.stateMachineArn });
    new CfnOutput(this, 'WakeStateMachineArn', { value: this.wake.stateMachine.stateMachineArn });
  }

  private handler(
    id: string,
    folder: string,
    opts: Pick<lambda.FunctionProps, 'description' | 'timeout' | 'memorySize' | 'environment'>,
  ): NodejsFunction {
    return antraalFunction(this, id, { entry: join(FUNCTIONS_SRC, folder, 'handler.ts'), ...opts });
  }

  private allowTable(fn: lambda.IFunction, actions: string[]): void {
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: actions.map((a) => `dynamodb:${a}`),
        resources: [this.table.tableArn],
      }),
    );
  }
}
