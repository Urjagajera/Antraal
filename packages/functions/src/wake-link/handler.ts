import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { DeleteCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  EXPECTED_WAKE_SECONDS,
  REGION,
  SK_META,
  acquireWakeLockParams,
  attachExecutionParams,
  nowEpochSeconds,
  projectPk,
  releaseWakeLockParams,
  type Project,
  type WakeStatusResponse,
} from '@antraal/core';
import { docClient, getProject, getWakeLock, isConditionalCheckFailed, tableName, writeAudit } from '../lib/db';
import { json } from '../lib/http';
import { renderWakePage, type WakePageState } from './page';

/**
 * Public routes (no login), CLAUDE.md §3.4:
 *   GET /w/{projectId}         awake -> 302 to the app; asleep -> start one wake + wake page
 *   GET /w/{projectId}/status  JSON WakeStatusResponse, polled by the wake page
 *
 * Env: TABLE_NAME, WAKE_STATE_MACHINE_ARN.
 * IAM: dynamodb:GetItem/PutItem/UpdateItem/DeleteItem on the table, states:StartExecution on the wake state machine.
 *
 * Wake workflow input: { projectId, lockAcquiredAt }. The workflow must set the project to
 * 'awake' with currentAppUrl (or 'error' with errorMessage) and release the lock with
 * releaseWakeLockParams(table, projectId, lockAcquiredAt).
 */

export interface WakeDeps {
  db: DynamoDBDocumentClient;
  sfn: SFNClient;
  table: string;
  stateMachineArn: string;
  now: () => Date;
}

let sfnClient: SFNClient | undefined;
function defaultDeps(): WakeDeps {
  sfnClient ??= new SFNClient({ region: process.env['AWS_REGION'] ?? REGION });
  return {
    db: docClient(),
    sfn: sfnClient,
    table: tableName(),
    stateMachineArn: process.env['WAKE_STATE_MACHINE_ARN'] ?? '',
    now: () => new Date(),
  };
}

const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Only redirect to http(s) URLs stored by our own workflow. */
export function safeAppUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function html(statusCode: number, state: WakePageState): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
    body: renderWakePage(state),
  };
}

function secondsLeft(acquiredAt: string | undefined, now: Date): number {
  if (!acquiredAt) return EXPECTED_WAKE_SECONDS;
  const elapsed = (now.getTime() - Date.parse(acquiredAt)) / 1000;
  return Math.max(15, Math.round(EXPECTED_WAKE_SECONDS - elapsed));
}

/** Remembers the visit (for auto-sleep). Best effort: a failure must not block the visitor. */
async function touchLastVisit(deps: WakeDeps, projectId: string): Promise<void> {
  try {
    await deps.db.send(
      new UpdateCommand({
        TableName: deps.table,
        Key: { PK: projectPk(projectId), SK: SK_META },
        UpdateExpression: 'SET lastVisitAt = :t',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: { ':t': deps.now().toISOString() },
      }),
    );
  } catch (e) {
    console.warn('could not record visit', e);
  }
}

/**
 * Starts exactly one wake (safety rule 7). Returns 'started', or 'already-running' if another
 * visit holds the lock. Throws if the workflow could not be started (lock is released first).
 */
export async function startWake(deps: WakeDeps, project: Project): Promise<'started' | 'already-running'> {
  const nowDate = deps.now();
  const lockParams = acquireWakeLockParams(deps.table, project.projectId, nowEpochSeconds(nowDate));
  try {
    await deps.db.send(new PutCommand(lockParams));
  } catch (e) {
    if (isConditionalCheckFailed(e)) return 'already-running';
    throw e;
  }

  const lockAcquiredAt = lockParams.Item.acquiredAt;
  try {
    if (!deps.stateMachineArn) throw new Error('WAKE_STATE_MACHINE_ARN is not set');
    const exec = await deps.sfn.send(
      new StartExecutionCommand({
        stateMachineArn: deps.stateMachineArn,
        name: `wake-${project.projectId}-${nowEpochSeconds(nowDate)}`,
        input: JSON.stringify({ projectId: project.projectId, lockAcquiredAt }),
      }),
    );
    if (exec.executionArn) {
      await deps.db.send(new UpdateCommand(attachExecutionParams(deps.table, project.projectId, lockAcquiredAt, exec.executionArn)));
    }
    try {
      await deps.db.send(
        new UpdateCommand({
          TableName: deps.table,
          Key: { PK: projectPk(project.projectId), SK: SK_META },
          UpdateExpression: 'SET #s = :waking, updatedAt = :t',
          ConditionExpression: '#s = :sleeping',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':waking': 'waking', ':sleeping': 'sleeping', ':t': nowDate.toISOString() },
        }),
      );
    } catch (e) {
      if (!isConditionalCheckFailed(e)) throw e;
    }
    await writeAudit(deps.db, deps.table, {
      projectId: project.projectId,
      timestamp: nowDate.toISOString(),
      actor: 'wake-link',
      action: 'StartWake',
      resourceId: null,
      result: 'success',
      before: { status: project.status },
      after: { status: 'waking', executionArn: exec.executionArn ?? null },
      details: null,
    });
    return 'started';
  } catch (e) {
    try {
      await deps.db.send(new DeleteCommand(releaseWakeLockParams(deps.table, project.projectId, lockAcquiredAt)));
    } catch (releaseError) {
      console.error('could not release wake lock', releaseError);
    }
    await writeAudit(deps.db, deps.table, {
      projectId: project.projectId,
      timestamp: nowDate.toISOString(),
      actor: 'wake-link',
      action: 'StartWake',
      resourceId: null,
      result: 'failure',
      before: { status: project.status },
      after: null,
      details: (e as Error).message,
    }).catch(() => undefined);
    throw e;
  }
}

export async function handleWakeLink(projectId: string, deps: WakeDeps): Promise<APIGatewayProxyStructuredResultV2> {
  if (!PROJECT_ID.test(projectId)) return html(404, { kind: 'not-found' });
  const project = await getProject(deps.db, deps.table, projectId);
  if (!project) return html(404, { kind: 'not-found' });

  await touchLastVisit(deps, projectId);

  switch (project.status) {
    case 'awake': {
      const url = safeAppUrl(project.currentAppUrl);
      if (url) return { statusCode: 302, headers: { location: url, 'cache-control': 'no-store' } };
      return html(503, { kind: 'error', projectName: project.name, message: 'The project is marked awake but has no app address yet.' });
    }
    case 'sleeping': {
      try {
        await startWake(deps, project);
      } catch (e) {
        console.error('could not start wake', e);
        return html(503, { kind: 'error', projectName: project.name, message: 'Could not start waking up. Please try again in a minute.' });
      }
      return html(200, { kind: 'waking', projectName: project.name, secondsLeft: EXPECTED_WAKE_SECONDS });
    }
    case 'waking': {
      const lock = await getWakeLock(deps.db, deps.table, projectId);
      return html(200, { kind: 'waking', projectName: project.name, secondsLeft: secondsLeft(lock?.acquiredAt, deps.now()) });
    }
    case 'sleeping-in-progress':
      return html(200, { kind: 'sleeping-in-progress', projectName: project.name });
    case 'error':
      return html(503, { kind: 'error', projectName: project.name, message: project.errorMessage ?? 'The last wake did not succeed.' });
  }
}

export async function handleWakeStatus(projectId: string, deps: WakeDeps): Promise<APIGatewayProxyStructuredResultV2> {
  if (!PROJECT_ID.test(projectId)) return json(404, { error: { code: 'not-found', message: 'Project not found' } });
  const project = await getProject(deps.db, deps.table, projectId);
  if (!project) return json(404, { error: { code: 'not-found', message: 'Project not found' } });

  let estimatedSecondsLeft: number | null = null;
  if (project.status === 'waking') {
    const lock = await getWakeLock(deps.db, deps.table, projectId);
    estimatedSecondsLeft = secondsLeft(lock?.acquiredAt, deps.now());
  }
  const body: WakeStatusResponse = {
    projectName: project.name,
    status: project.status,
    appUrl: project.status === 'awake' ? safeAppUrl(project.currentAppUrl) : null,
    message:
      project.status === 'error'
        ? (project.errorMessage ?? 'The last wake did not succeed.')
        : project.status === 'sleeping-in-progress'
          ? 'Still going to sleep. It will wake up right after.'
          : null,
    estimatedSecondsLeft,
  };
  return json(200, body);
}

/** Single Lambda for both public routes. */
export async function handleWakeRequest(
  event: Pick<APIGatewayProxyEventV2, 'rawPath' | 'pathParameters'>,
  deps: WakeDeps = defaultDeps(),
): Promise<APIGatewayProxyStructuredResultV2> {
  const projectId = event.pathParameters?.['projectId'] ?? '';
  try {
    return event.rawPath.replace(/\/+$/, '').endsWith('/status')
      ? await handleWakeStatus(projectId, deps)
      : await handleWakeLink(projectId, deps);
  } catch (e) {
    console.error('wake-link failed', e);
    return event.rawPath.endsWith('/status')
      ? json(500, { error: { code: 'internal', message: 'Something went wrong.' } })
      : html(500, { kind: 'error', projectName: 'This project', message: 'Something went wrong. Please try again in a minute.' });
  }
}

export const handler = (event: APIGatewayProxyEventV2) => handleWakeRequest(event);
