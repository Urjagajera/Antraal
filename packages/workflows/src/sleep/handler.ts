import { EC2Client } from '@aws-sdk/client-ec2';
import { S3Client } from '@aws-sdk/client-s3';
import { REGION } from '@antraal/core';
import { docClient, tableName } from '@antraal/functions/db';
import { newId } from '@antraal/functions/ids';
import {
  addressRelease,
  failSafe,
  finish,
  instanceCheck,
  instanceFinish,
  instanceStart,
  loadPlan,
  recordFailure,
  volumeCheck,
  volumeFinish,
  volumeStart,
  type CheckInput,
  type FinishInput,
  type PlanRef,
  type RecordFailureInput,
  type SleepDeps,
  type StepInput,
} from './steps';
import { DynamoSleepStore, S3ManifestFiles } from './store';

/**
 * One Lambda for every SleepProject task; the state machine says which step to run.
 * Env: TABLE_NAME, MANIFEST_BUCKET.
 */
export type SleepEvent =
  | ({ step: 'load-plan' } & PlanRef)
  | ({ step: 'instance-start' | 'instance-finish' | 'volume-start' | 'volume-finish' | 'address-release' } & StepInput)
  | ({ step: 'instance-check' | 'volume-check' } & CheckInput)
  | ({ step: 'finish' } & FinishInput)
  | ({ step: 'record-failure' } & RecordFailureInput)
  | ({ step: 'fail-safe'; error?: { Error?: string; Cause?: string } } & PlanRef);

let defaults: SleepDeps | undefined;
function defaultDeps(): SleepDeps {
  if (!defaults) {
    const region = process.env['AWS_REGION'] ?? REGION;
    const bucket = process.env['MANIFEST_BUCKET'];
    if (!bucket) throw new Error('MANIFEST_BUCKET is not set');
    defaults = {
      ec2: new EC2Client({ region }),
      store: new DynamoSleepStore(docClient(), tableName()),
      files: new S3ManifestFiles(new S3Client({ region }), bucket),
      now: () => new Date(),
      newId,
    };
  }
  return defaults;
}

export async function handleSleepStep(event: SleepEvent, deps: SleepDeps = defaultDeps()): Promise<unknown> {
  switch (event.step) {
    case 'load-plan':
      return loadPlan(event, deps);
    case 'instance-start':
      return instanceStart(event, deps);
    case 'instance-check':
      return instanceCheck(event, deps);
    case 'instance-finish':
      return instanceFinish(event, deps);
    case 'volume-start':
      return volumeStart(event, deps);
    case 'volume-check':
      return volumeCheck(event, deps);
    case 'volume-finish':
      return volumeFinish(event, deps);
    case 'address-release':
      return addressRelease(event, deps);
    case 'finish':
      return finish(event, deps);
    case 'record-failure':
      return recordFailure(event, deps);
    case 'fail-safe':
      return failSafe(event, deps);
    default:
      throw new Error(`Unknown sleep step: ${(event as { step?: string }).step}`);
  }
}

export const handler = (event: SleepEvent) => handleSleepStep(event);
