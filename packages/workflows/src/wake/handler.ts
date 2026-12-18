import { EC2Client } from '@aws-sdk/client-ec2';
import { S3Client } from '@aws-sdk/client-s3';
import { REGION } from '@antraal/core';
import { docClient, tableName } from '@antraal/functions/db';
import { newId } from '@antraal/functions/ids';
import { S3ManifestFiles } from '../sleep/store';
import { httpProbe } from './probe';
import {
  failSafe,
  finish,
  healthCheck,
  instanceCheck,
  launch,
  load,
  recordFailure,
  type CheckInput,
  type FinishInput,
  type HealthInput,
  type RecordFailureInput,
  type StepInput,
  type WakeDeps,
  type WakeRef,
} from './steps';
import { DynamoWakeStore } from './store';

/**
 * One Lambda for every WakeProject task; the state machine says which step to run.
 * Env: TABLE_NAME, MANIFEST_BUCKET.
 */
export type WakeEvent =
  | ({ step: 'load' } & WakeRef)
  | ({ step: 'launch' } & StepInput)
  | ({ step: 'instance-check' } & CheckInput)
  | ({ step: 'health-check' } & HealthInput)
  | ({ step: 'finish' } & FinishInput)
  | ({ step: 'record-failure' } & RecordFailureInput)
  | ({ step: 'fail-safe'; error?: { Error?: string; Cause?: string } } & WakeRef);

let defaults: WakeDeps | undefined;
function defaultDeps(): WakeDeps {
  if (!defaults) {
    const region = process.env['AWS_REGION'] ?? REGION;
    const bucket = process.env['MANIFEST_BUCKET'];
    if (!bucket) throw new Error('MANIFEST_BUCKET is not set');
    defaults = {
      ec2: new EC2Client({ region }),
      store: new DynamoWakeStore(docClient(), tableName()),
      files: new S3ManifestFiles(new S3Client({ region }), bucket),
      probe: httpProbe,
      now: () => new Date(),
      newId,
    };
  }
  return defaults;
}

export async function handleWakeStep(event: WakeEvent, deps: WakeDeps = defaultDeps()): Promise<unknown> {
  switch (event.step) {
    case 'load':
      return load(event, deps);
    case 'launch':
      return launch(event, deps);
    case 'instance-check':
      return instanceCheck(event, deps);
    case 'health-check':
      return healthCheck(event, deps);
    case 'finish':
      return finish(event, deps);
    case 'record-failure':
      return recordFailure(event, deps);
    case 'fail-safe':
      return failSafe(event, deps);
    default:
      throw new Error(`Unknown wake step: ${(event as { step?: unknown }).step}`);
  }
}

export const handler = (event: WakeEvent) => handleWakeStep(event);
