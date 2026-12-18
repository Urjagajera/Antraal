import { Duration, Stack } from 'aws-cdk-lib';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import type * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { MANAGED_TAG_KEY, MANAGED_TAG_VALUE } from '@antraal/core';
import { SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE, WAKE_POLL_SECONDS, WAKE_STATE_MACHINE_NAME } from './config';
import { antraalFunction } from './node-function';
import { RETRY_COUNT, STEP_TIMEOUT, at, lambdaStep } from './workflow-tasks';

const STEPS_ENTRY = fileURLToPath(new URL('../../packages/workflows/src/wake/handler.ts', import.meta.url));

export interface WakeWorkflowProps {
  table: dynamodb.ITable;
  manifestBucket: s3.IBucket;
}

const REF = { projectId: at('$.projectId'), lockAcquiredAt: at('$.lockAcquiredAt') };
const ITEM = { ...REF, resourceId: at('$.resourceId'), deadline: at('$.deadline') };

/**
 * WakeProject (CLAUDE.md §6). Input `{ projectId, lockAcquiredAt }`, started by the wake link
 * after it took the wake lock and set the project to 'waking'.
 *
 *   Prepare wake (still ours? every AMI ready?)
 *   -> each EC2 instance: RunInstances from AMI + manifest (or reuse an earlier attempt's copy)
 *                         -> wait until running
 *   -> HTTP health check on the new public DNS every 10 s, until 2 min before the lock expires
 *   -> Finish: status awake + new app URL (or error + reason) and lock released, in one write
 *
 * Fail safe catches everything else, so a crash never leaves the project 'waking' with the lock held.
 */
export class WakeWorkflow extends Construct {
  readonly steps: NodejsFunction;
  readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: WakeWorkflowProps) {
    super(scope, id);

    this.steps = antraalFunction(this, 'Steps', {
      entry: STEPS_ENTRY,
      description: 'WakeProject steps: relaunch from AMI, health check, mark awake',
      timeout: STEP_TIMEOUT,
      environment: { TABLE_NAME: props.table.tableName, MANIFEST_BUCKET: props.manifestBucket.bucketName },
    });
    this.grantSteps(props);

    const finish = this.task(
      'Finish',
      { step: 'finish', ...REF, instances: sfn.JsonPath.listAt('$.instances'), health: sfn.JsonPath.objectAt('$.health') },
      '$.outcome',
    );

    // Health check loop: one round per call, the state machine waits in between.
    const health = this.task(
      'Health check',
      { step: 'health-check', ...REF, deadline: at('$.wake.deadline'), instances: sfn.JsonPath.listAt('$.instances') },
      '$.health',
    );
    const waitForApp = new sfn.Wait(this, 'Wait for app', { time: sfn.WaitTime.duration(Duration.seconds(WAKE_POLL_SECONDS)) });
    health.next(
      new sfn.Choice(this, 'App answering?')
        .when(sfn.Condition.booleanEquals('$.health.ok', false), finish)
        .when(sfn.Condition.booleanEquals('$.health.ready', true), finish)
        .otherwise(waitForApp.next(health)),
    );

    const instances = new sfn.Map(this, 'Instances', { itemsPath: '$.wake.instances', resultPath: '$.instances', maxConcurrency: 5 }).itemProcessor(
      this.startInstance(),
    );

    // Nothing could be started: go straight to Finish with the reason, so it is recorded.
    const nothingToStart = new sfn.Pass(this, 'Nothing to start', {
      parameters: {
        ...REF,
        instances: [],
        health: { ok: false, ready: false, appUrl: null, instanceId: null, error: at('$.wake.error') },
      },
    });

    const prepare = this.task('Prepare wake', { step: 'load', ...REF }, '$.wake');
    const run = new sfn.Parallel(this, 'Wake project', { outputPath: '$[0].outcome' }).branch(
      prepare.next(
        new sfn.Choice(this, 'Anything to start?')
          .when(sfn.Condition.booleanEquals('$.wake.ok', false), nothingToStart.next(finish))
          .otherwise(instances.next(health)),
      ),
    );
    const failSafe = this.task('Fail safe', { step: 'fail-safe', ...REF, error: sfn.JsonPath.objectAt('$.error') }, '$.failSafe');
    run.addCatch(
      failSafe.next(new sfn.Fail(this, 'Wake failed', { error: 'WakeFailed', cause: 'The wake workflow stopped unexpectedly. See the audit log.' })),
      { errors: [sfn.Errors.ALL], resultPath: '$.error' },
    );

    this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      stateMachineName: WAKE_STATE_MACHINE_NAME,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(run),
      comment: 'Antraal: bring one slept project back from its AMIs',
      // Last resort only (it skips Fail safe). The steps stop 2 minutes before the 20-minute
      // lock expires; after that the wake page offers "Try again" anyway.
      timeout: Duration.minutes(25),
    });
  }

  /** RunInstances (or reuse) -> poll until running -> result, for one slept instance. */
  private startInstance(): sfn.IChainable {
    const done = new sfn.Pass(this, 'Instance result', { outputPath: '$.result' });
    const failed = sfn.Condition.booleanEquals('$.result.ok', false);

    const launch = this.task('Start instance', { step: 'launch', ...ITEM, retryCount: RETRY_COUNT }, '$.result');
    launch.addCatch(
      this.task('Start instance (crashed)', { step: 'record-failure', ...ITEM, action: 'RunInstances', error: sfn.JsonPath.objectAt('$.error') }, '$.result').next(done),
      { errors: [sfn.Errors.ALL], resultPath: '$.error' },
    );

    const wait = new sfn.Wait(this, 'Wait for instance', { time: sfn.WaitTime.duration(Duration.seconds(WAKE_POLL_SECONDS)) });
    const check = this.task(
      'Is instance running?',
      { step: 'instance-check', ...ITEM, instanceId: at('$.result.instanceId'), retryCount: RETRY_COUNT },
      '$.result',
    );
    check.addCatch(
      this.task(
        'Is instance running? (crashed)',
        // $.result still holds the last good answer, so the instance ID survives for cleanup.
        { step: 'record-failure', ...ITEM, action: 'InstanceRunning', instanceId: at('$.result.instanceId'), error: sfn.JsonPath.objectAt('$.error') },
        '$.result',
      ).next(done),
      { errors: [sfn.Errors.ALL], resultPath: '$.error' },
    );

    return launch.next(
      new sfn.Choice(this, 'Started?')
        .when(failed, done)
        .otherwise(
          wait.next(check).next(
            new sfn.Choice(this, 'Running?')
              .when(failed, done)
              .when(sfn.Condition.booleanEquals('$.result.ready', true), done)
              .otherwise(wait),
          ),
        ),
    );
  }

  private task(name: string, payload: Record<string, unknown>, resultPath: string): tasks.LambdaInvoke {
    return lambdaStep(this, name, this.steps, payload, resultPath);
  }

  private grantSteps(props: WakeWorkflowProps): void {
    const add = (statement: iam.PolicyStatementProps) => this.steps.addToRolePolicy(new iam.PolicyStatement(statement));
    const inThisRegion = { 'aws:RequestedRegion': Stack.of(this).region };

    // UpdateItem + DeleteItem: the final transaction (status, then lock release).
    add({ actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], resources: [props.table.tableArn] });
    add({ actions: ['s3:GetObject'], resources: [props.manifestBucket.arnForObjects('manifests/*')] });
    add({ sid: 'ReadEc2', actions: ['ec2:DescribeInstances'], resources: ['*'] });
    add({ sid: 'Relaunch', actions: ['ec2:RunInstances'], resources: ['*'], conditions: { StringEquals: inThisRegion } });
    add({
      sid: 'TagRelaunched',
      actions: ['ec2:CreateTags'],
      resources: ['*'],
      conditions: { StringEquals: { 'ec2:CreateAction': 'RunInstances' } },
    });
    // RunInstances with the student's instance profile needs PassRole on its role. Its name is
    // only known from the manifest, so this is limited to handing roles to EC2.
    add({
      sid: 'PassInstanceRole',
      actions: ['iam:PassRole'],
      resources: ['*'],
      conditions: { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } },
    });
    // Only copies Antraal launched itself can be stopped after a failed wake.
    add({
      sid: 'StopFailedCopy',
      actions: ['ec2:TerminateInstances'],
      resources: ['*'],
      conditions: { StringEquals: { ...inThisRegion, [`aws:ResourceTag/${MANAGED_TAG_KEY}`]: MANAGED_TAG_VALUE } },
    });
    // Safety rule 4 in IAM as well as in code.
    add({
      sid: 'NeverTouchAntraal',
      effect: iam.Effect.DENY,
      actions: ['ec2:TerminateInstances', 'iam:PassRole'],
      resources: ['*'],
      conditions: { StringEquals: { [`aws:ResourceTag/${SYSTEM_TAG_KEY}`]: SYSTEM_TAG_VALUE } },
    });
  }
}
