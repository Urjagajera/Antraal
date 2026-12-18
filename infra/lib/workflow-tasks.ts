import { Duration } from 'aws-cdk-lib';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type { Construct } from 'constructs';
import { WORKFLOW_STEP_RETRIES } from './config';

/** How long one step Lambda may run; the task gives it 30 s more before Step Functions gives up. */
export const STEP_TIMEOUT = Duration.seconds(60);

export const at = sfn.JsonPath.stringAt;

/** Lets a step re-throw throttling while retries remain, and record a failure on the last try. */
export const RETRY_COUNT = sfn.JsonPath.numberAt('$$.State.RetryCount');

/**
 * One call to a workflow's step Lambda. The state gets exactly what the Lambda returned (no
 * invocation metadata), and every error is retried WORKFLOW_STEP_RETRIES times with backoff.
 * Steps are idempotent, so a retry after a timeout is safe.
 */
export function lambdaStep(
  scope: Construct,
  name: string,
  fn: lambda.IFunction,
  payload: Record<string, unknown>,
  resultPath: string,
): tasks.LambdaInvoke {
  const task = new tasks.LambdaInvoke(scope, name, {
    lambdaFunction: fn,
    payload: sfn.TaskInput.fromObject(payload),
    payloadResponseOnly: true,
    retryOnServiceExceptions: false,
    resultPath,
    taskTimeout: sfn.Timeout.duration(STEP_TIMEOUT.plus(Duration.seconds(30))),
  });
  task.addRetry({
    errors: [sfn.Errors.ALL],
    maxAttempts: WORKFLOW_STEP_RETRIES,
    interval: Duration.seconds(5),
    backoffRate: 2,
    jitterStrategy: sfn.JitterType.FULL,
  });
  return task;
}
