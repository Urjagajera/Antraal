import { ArnFormat, Duration, Stack } from 'aws-cdk-lib';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import type { SleepStep } from '@antraal/core';
import { SLEEP_POLL_SECONDS, SLEEP_STATE_MACHINE_NAME, SLEEP_STEP_RETRIES, SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE } from './config';
import { antraalFunction } from './node-function';

const STEPS_ENTRY = fileURLToPath(new URL('../../packages/workflows/src/sleep/handler.ts', import.meta.url));
const STEP_TIMEOUT = Duration.seconds(60);

/** EC2 calls that change or delete a student's resource. Only the step Lambda may make them. */
export const SLEEP_DESTRUCTIVE_ACTIONS = [
  'ec2:ModifyInstanceAttribute', // DeleteOnTermination=true for volumes the AMI already holds
  'ec2:TerminateInstances',
  'ec2:DeleteVolume',
  'ec2:DisassociateAddress',
  'ec2:ReleaseAddress',
];

export interface SleepWorkflowProps {
  table: dynamodb.ITable;
  manifestBucket: s3.IBucket;
}

type Item = 'instance' | 'volume';
type ItemKind = 'ec2-instance' | 'ebs-volume' | 'elastic-ip';

const at = sfn.JsonPath.stringAt;
const ITEM = { projectId: at('$.projectId'), planId: at('$.planId'), resourceId: at('$.resourceId') };

/**
 * SleepProject (CLAUDE.md §6). Input `{ projectId, planId }`, started by the planner on approve.
 *
 *   Load plan
 *   -> in parallel, one branch per resource type:
 *        each EC2 instance:     save config + start AMI -> wait until available -> terminate
 *        each unattached EBS:   start snapshot          -> wait until completed -> delete
 *   -> each Elastic IP: record and release (after the instances, as a release fails while in use)
 *   -> Finish: plan completed / partially-failed / failed, project sleeping / error / awake
 *
 * Every step is one call to the same Lambda (packages/workflows/src/sleep/handler.ts), which
 * re-checks the plan, the live tags and the restore point before each delete. A step that keeps
 * crashing is caught and written to the audit log, so one bad resource never stops the others.
 * Anything else that goes wrong is caught around the whole run by Fail safe, so a crash never
 * leaves the project stuck in "sleeping-in-progress".
 */
export class SleepWorkflow extends Construct {
  readonly steps: NodejsFunction;
  readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: SleepWorkflowProps) {
    super(scope, id);

    this.steps = antraalFunction(this, 'Steps', {
      entry: STEPS_ENTRY,
      description: 'SleepProject steps: restore points, then terminate/delete/release',
      timeout: STEP_TIMEOUT,
      environment: { TABLE_NAME: props.table.tableName, MANIFEST_BUCKET: props.manifestBucket.bucketName },
    });
    this.grantSteps(props);

    const loadPlan = this.task('Load plan', { step: 'load-plan', projectId: at('$.projectId'), planId: at('$.planId') }, '$.plan');

    const instances = new sfn.Map(this, 'EC2 instances', { itemsPath: '$.plan.instances', maxConcurrency: 5 }).itemProcessor(
      this.restorePointThenDelete('instance', 'ec2-instance', 'Instance', 'AMI'),
    );
    const volumes = new sfn.Map(this, 'Unattached volumes', { itemsPath: '$.plan.volumes', maxConcurrency: 5 }).itemProcessor(
      this.restorePointThenDelete('volume', 'ebs-volume', 'Volume', 'snapshot'),
    );
    const instancesAndVolumes = new sfn.Parallel(this, 'Instances and volumes', { resultPath: '$.results' })
      .branch(instances)
      .branch(volumes);

    const addressDone = this.itemDone('Elastic IP: result', 'elastic-ip');
    const release = this.itemTask('Elastic IP: record and release', { step: 'address-release', ...ITEM }, addressDone, 'delete');
    const addresses = new sfn.Map(this, 'Elastic IPs', { itemsPath: '$.plan.addresses', maxConcurrency: 5, resultPath: '$.addressResults' }).itemProcessor(
      release.next(addressDone),
    );

    const finish = this.task(
      'Finish',
      {
        step: 'finish',
        projectId: at('$.projectId'),
        planId: at('$.planId'),
        instanceResults: sfn.JsonPath.listAt('$.results[0]'),
        volumeResults: sfn.JsonPath.listAt('$.results[1]'),
        addressResults: sfn.JsonPath.listAt('$.addressResults'),
      },
      '$.outcome',
    );

    // A Parallel with one branch is the way to put a Catch around a whole chain.
    const run = new sfn.Parallel(this, 'Sleep project', { outputPath: '$[0].outcome' }).branch(
      loadPlan.next(instancesAndVolumes).next(addresses).next(finish),
    );
    const failSafe = this.task(
      'Fail safe',
      { step: 'fail-safe', projectId: at('$.projectId'), planId: at('$.planId'), error: sfn.JsonPath.objectAt('$.error') },
      '$.failSafe',
    );
    run.addCatch(
      failSafe.next(new sfn.Fail(this, 'Sleep failed', { error: 'SleepFailed', cause: 'The sleep workflow stopped unexpectedly. See the audit log.' })),
      { errors: [sfn.Errors.ALL], resultPath: '$.error' },
    );

    this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      stateMachineName: SLEEP_STATE_MACHINE_NAME,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(run),
      comment: 'Antraal: put one approved project to sleep (restore point first, then delete)',
      // Last resort only: an execution timeout skips Fail safe. The steps give up much earlier
      // (AMI after 45 min, snapshot after 60 min) and are caught normally.
      timeout: Duration.hours(3),
    });
  }

  /** ARN pattern of this workflow's executions, for states:DescribeExecution. */
  executionArnPattern(): string {
    return Stack.of(this).formatArn({
      service: 'states',
      resource: 'execution',
      resourceName: `${SLEEP_STATE_MACHINE_NAME}:*`,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
  }

  /** start (manifest + restore point) -> poll until ready -> delete -> result, for one resource. */
  private restorePointThenDelete(item: Item, kind: ItemKind, label: string, restorePoint: string): sfn.IChainable {
    const done = this.itemDone(`${label}: result`, kind);
    const failed = sfn.Condition.booleanEquals('$.result.ok', false);

    const start = this.itemTask(`${label}: save config, start ${restorePoint}`, { step: `${item}-start`, ...ITEM }, done, 'create-restore-point');
    const wait = new sfn.Wait(this, `${label}: wait for ${restorePoint}`, {
      time: sfn.WaitTime.duration(Duration.seconds(SLEEP_POLL_SECONDS)),
    });
    const check = this.itemTask(
      `${label}: is ${restorePoint} ready?`,
      { step: `${item}-check`, ...ITEM, restorePointId: at('$.result.restorePointId'), startedAt: at('$.result.startedAt') },
      done,
      'restore-point-ready',
    );
    const remove = this.itemTask(`${label}: delete`, { step: `${item}-finish`, ...ITEM }, done, 'delete');

    return start.next(
      new sfn.Choice(this, `${label}: started?`)
        .when(failed, done)
        .otherwise(
          wait.next(check).next(
            new sfn.Choice(this, `${label}: ${restorePoint} ready?`)
              .when(failed, done)
              .when(sfn.Condition.booleanEquals('$.result.ready', true), remove.next(done))
              .otherwise(wait),
          ),
        ),
    );
  }

  /**
   * A step for one resource. `retryCount` lets the Lambda re-throw throttling for Step Functions
   * to retry, and record a failure on the last attempt. If the Lambda itself keeps crashing, the
   * Catch writes that to the audit log under `sleepStep` and the resource ends as not done.
   */
  private itemTask(name: string, payload: Record<string, unknown>, done: sfn.State, sleepStep: SleepStep): tasks.LambdaInvoke {
    const step = this.task(name, { ...payload, retryCount: sfn.JsonPath.numberAt('$$.State.RetryCount') }, '$.result');
    const recordFailure = this.task(
      `${name} (crashed)`,
      { step: 'record-failure', ...ITEM, sleepStep, error: sfn.JsonPath.objectAt('$.error') },
      '$.result',
    );
    step.addCatch(recordFailure.next(done), { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    return step;
  }

  /** What each resource reports to Finish (ItemResult in packages/workflows). */
  private itemDone(name: string, kind: ItemKind): sfn.Pass {
    return new sfn.Pass(this, name, {
      parameters: { resourceId: at('$.resourceId'), kind, ok: at('$.result.ok'), error: at('$.result.error') },
    });
  }

  private task(name: string, payload: Record<string, unknown>, resultPath: string): tasks.LambdaInvoke {
    const task = new tasks.LambdaInvoke(this, name, {
      lambdaFunction: this.steps,
      payload: sfn.TaskInput.fromObject(payload),
      // The state is just what the Lambda returned, no invocation metadata around it.
      payloadResponseOnly: true,
      retryOnServiceExceptions: false,
      resultPath,
      taskTimeout: sfn.Timeout.duration(STEP_TIMEOUT.plus(Duration.seconds(30))),
    });
    task.addRetry({
      errors: [sfn.Errors.ALL],
      maxAttempts: SLEEP_STEP_RETRIES,
      interval: Duration.seconds(5),
      backoffRate: 2,
      jitterStrategy: sfn.JitterType.FULL,
    });
    return task;
  }

  private grantSteps(props: SleepWorkflowProps): void {
    const add = (statement: iam.PolicyStatementProps) => this.steps.addToRolePolicy(new iam.PolicyStatement(statement));
    const inThisRegion = { StringEquals: { 'aws:RequestedRegion': Stack.of(this).region } };

    add({ actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'], resources: [props.table.tableArn] });
    add({ actions: ['s3:GetObject', 's3:PutObject'], resources: [props.manifestBucket.arnForObjects('manifests/*')] });
    add({
      sid: 'ReadEc2',
      actions: [
        'ec2:DescribeInstances',
        'ec2:DescribeInstanceAttribute',
        'ec2:DescribeVolumes',
        'ec2:DescribeAddresses',
        'ec2:DescribeImages',
        'ec2:DescribeSnapshots',
      ],
      resources: ['*'], // Describe calls have no resource-level permissions
    });
    add({ sid: 'CreateRestorePoints', actions: ['ec2:CreateImage', 'ec2:CreateSnapshot'], resources: ['*'], conditions: inThisRegion });
    add({
      sid: 'TagRestorePoints',
      actions: ['ec2:CreateTags'],
      resources: ['*'],
      conditions: { StringEquals: { 'ec2:CreateAction': ['CreateImage', 'CreateSnapshot'] } },
    });
    // Which resources may be deleted is decided in code (approved plan, restore point ready);
    // IAM can't know a student's resource IDs in advance.
    add({ sid: 'Sleep', actions: SLEEP_DESTRUCTIVE_ACTIONS, resources: ['*'], conditions: inThisRegion });
    // Safety rule 4, enforced by IAM as well as in code: even a bug cannot touch Antraal itself.
    add({
      sid: 'NeverTouchAntraal',
      effect: iam.Effect.DENY,
      actions: [...SLEEP_DESTRUCTIVE_ACTIONS, 'ec2:CreateImage', 'ec2:CreateSnapshot'],
      resources: ['*'],
      conditions: { StringEquals: { [`aws:ResourceTag/${SYSTEM_TAG_KEY}`]: SYSTEM_TAG_VALUE } },
    });
  }
}
