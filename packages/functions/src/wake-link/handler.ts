import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { DeleteCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  EXPECTED_WAKE_SECONDS,
  REGION,
  SK_META,
  acquireWakeLockParams,
  attachExecutionParams,
  isWakeLockHeld,
  nowEpochSeconds,
  projectPk,
  releaseWakeLockParams,
  type Project,
  type ProjectStatus,
  type WakeStatusResponse,
} from '@antraal/core';
import { docClient, getProject, getWakeLock, isConditionalCheckFailed, tableName, writeAudit } from '../lib/db';
import { json } from '../lib/http';
import { renderWakePage, type WakePageState } from './page';

/**
 * Public routes (no login), CLAUDE.md §3.4:
 *   GET /w/{projectId}         awake -> 302 to the app; asleep -> start one wake + wake page
 *   GET /w/{projectId}?retry=1 'Try again' after a failed wake -> start one wake, redirect to the plain link
 *   GET /w/{projectId}/status  JSON WakeStatusResponse, polled by the wake page
 *
 * Env: TABLE_NAME, WAKE_STATE_MACHINE_ARN.
 * IAM: dynamodb:GetItem/PutItem/UpdateItem/DeleteItem on the table, states:StartExecution on the wake state machine.
 *
 * Wake workflow input: { projectId, lockAcquiredAt }. The workflow must set the project to
 * 'awake' with currentAppUrl (or 'error' with errorMessage) and only then release the lock with
 * releaseWakeLockParams(table, projectId, lockAcquiredAt). After a failure a visitor can start it
 * again, so it must first check for an instance an earlier attempt launched.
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

/** A failed wake can be tried again; a failed sleep cannot (see Project.wakePlanId). */
function canRetryWake(project: Project): boolean {
  return project.activePlanId !== null && project.wakePlanId === project.activePlanId;
}

/** Conditional status change, so a visit never overwrites what the workflow just wrote. */
async function moveStatus(
  deps: WakeDeps,
  project: Project,
  from: ProjectStatus,
  to: ProjectStatus,
  errorMessage: string | null,
): Promise<'ok' | 'changed'> {
  try {
    await deps.db.send(
      new UpdateCommand({
        TableName: deps.table,
        Key: { PK: projectPk(project.projectId), SK: SK_META },
        UpdateExpression: 'SET #s = :to, errorMessage = :msg, wakePlanId = :plan, updatedAt = :t',
        ConditionExpression: '#s = :from',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':to': to,
          ':from': from,
          ':msg': errorMessage,
          ':plan': project.activePlanId,
          ':t': deps.now().toISOString(),
        },
      }),
    );
    return 'ok';
  } catch (e) {
    if (isConditionalCheckFailed(e)) return 'changed';
    throw e;
  }
}

async function bestEffort(what: string, work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (e) {
    console.error(`could not ${what}`, e);
  }
}

/**
 * Starts exactly one wake (safety rule 7). Returns 'started', or 'already-running' if another
 * visit holds the lock or already changed the status. Throws if the workflow could not be started.
 *
 * Order: lock -> status 'waking' -> StartExecution. The lock is only given back while no
 * workflow is running; once it has started, the workflow owns the lock and releases it.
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
  const releaseLock = () =>
    bestEffort(
      'release the wake lock',
      deps.db.send(new DeleteCommand(releaseWakeLockParams(deps.table, project.projectId, lockAcquiredAt))),
    );
  const audit = (result: 'success' | 'failure', after: unknown, details: string | null) =>
    bestEffort(
      'write the wake audit entry',
      writeAudit(deps.db, deps.table, {
        projectId: project.projectId,
        timestamp: nowDate.toISOString(),
        actor: 'wake-link',
        action: 'StartWake',
        resourceId: null,
        result,
        before: { status: project.status },
        after,
        details,
      }),
    );

  let executionArn: string | undefined;
  let claimed = false;
  try {
    if (!deps.stateMachineArn) throw new Error('WAKE_STATE_MACHINE_ARN is not set');
    if ((await moveStatus(deps, project, project.status, 'waking', null)) === 'changed') {
      await releaseLock();
      return 'already-running';
    }
    claimed = true;
    // The name is fixed per lock, so an SDK retry cannot start a second execution.
    const exec = await deps.sfn.send(
      new StartExecutionCommand({
        stateMachineArn: deps.stateMachineArn,
        name: `wake-${project.projectId}-${nowEpochSeconds(nowDate)}`,
        input: JSON.stringify({ projectId: project.projectId, lockAcquiredAt }),
      }),
    );
    executionArn = exec.executionArn;
  } catch (e) {
    if (claimed) {
      await bestEffort('restore the project status', moveStatus(deps, project, 'waking', project.status, project.errorMessage));
    }
    await releaseLock();
    await audit('failure', null, (e as Error).message);
    throw e;
  }

  // The wake is running now. Nothing below may release the lock or report a failure.
  if (executionArn) {
    await bestEffort(
      'save the execution ARN',
      deps.db.send(new UpdateCommand(attachExecutionParams(deps.table, project.projectId, lockAcquiredAt, executionArn))),
    );
  }
  await audit('success', { status: 'waking', executionArn: executionArn ?? null }, null);
  return 'started';
}

const STALLED_MESSAGE = 'Waking up took too long and was stopped.';

/**
 * The project with its wake lock. A project still 'waking' without a valid lock has no workflow
 * working on it any more (it crashed or timed out): `stalled`.
 */
async function loadProject(deps: WakeDeps, projectId: string) {
  const project = await getProject(deps.db, deps.table, projectId);
  if (project?.status !== 'waking') return { project, lock: null, stalled: false };
  const lock = await getWakeLock(deps.db, deps.table, projectId);
  if (isWakeLockHeld(lock, nowEpochSeconds(deps.now()))) return { project, lock, stalled: false };
  // The workflow may have finished between the two reads: it sets the status, then frees the lock.
  const again = await getProject(deps.db, deps.table, projectId);
  return { project: again, lock: null, stalled: again?.status === 'waking' };
}

export async function handleWakeLink(projectId: string, deps: WakeDeps, retry = false): Promise<APIGatewayProxyStructuredResultV2> {
  if (!PROJECT_ID.test(projectId)) return html(404, { kind: 'not-found' });
  const { project, lock, stalled } = await loadProject(deps, projectId);
  if (!project) return html(404, { kind: 'not-found' });

  await touchLastVisit(deps, projectId);

  const couldNotStart = () =>
    html(503, {
      kind: 'error',
      projectName: project.name,
      message: 'Could not start waking up. Please try again in a minute.',
      retry: project.status !== 'sleeping' && canRetryWake(project),
    });

  if (retry) {
    if ((project.status === 'error' || stalled) && canRetryWake(project)) {
      try {
        await startWake(deps, project);
      } catch (e) {
        console.error('could not start wake', e);
        return couldNotStart();
      }
    }
    // Back to the plain link, so a page refresh never asks for another retry.
    return { statusCode: 303, headers: { location: `./${projectId}`, 'cache-control': 'no-store' } };
  }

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
        return couldNotStart();
      }
      return html(200, { kind: 'waking', projectName: project.name, secondsLeft: EXPECTED_WAKE_SECONDS });
    }
    case 'waking': {
      if (stalled) {
        return html(503, { kind: 'error', projectName: project.name, message: STALLED_MESSAGE, retry: canRetryWake(project) });
      }
      return html(200, { kind: 'waking', projectName: project.name, secondsLeft: secondsLeft(lock?.acquiredAt, deps.now()) });
    }
    case 'sleeping-in-progress':
      return html(200, { kind: 'sleeping-in-progress', projectName: project.name });
    case 'error':
      return html(503, {
        kind: 'error',
        projectName: project.name,
        message: project.errorMessage ?? 'The last wake did not succeed.',
        retry: canRetryWake(project),
      });
  }
}

export async function handleWakeStatus(projectId: string, deps: WakeDeps): Promise<APIGatewayProxyStructuredResultV2> {
  if (!PROJECT_ID.test(projectId)) return json(404, { error: { code: 'not-found', message: 'Project not found' } });
  const { project, lock, stalled } = await loadProject(deps, projectId);
  if (!project) return json(404, { error: { code: 'not-found', message: 'Project not found' } });

  const status = stalled ? 'error' : project.status;
  const estimatedSecondsLeft = status === 'waking' ? secondsLeft(lock?.acquiredAt, deps.now()) : null;
  const body: WakeStatusResponse = {
    projectName: project.name,
    status,
    appUrl: project.status === 'awake' ? safeAppUrl(project.currentAppUrl) : null,
    message:
      status === 'error'
        ? stalled
          ? STALLED_MESSAGE
          : (project.errorMessage ?? 'The last wake did not succeed.')
        : project.status === 'sleeping-in-progress'
          ? 'Still going to sleep. It will wake up right after.'
          : null,
    estimatedSecondsLeft,
  };
  return json(200, body);
}

/** Single Lambda for both public routes. */
export async function handleWakeRequest(
  event: Pick<APIGatewayProxyEventV2, 'rawPath' | 'pathParameters' | 'queryStringParameters'>,
  deps: WakeDeps = defaultDeps(),
): Promise<APIGatewayProxyStructuredResultV2> {
  const projectId = event.pathParameters?.['projectId'] ?? '';
  try {
    return event.rawPath.replace(/\/+$/, '').endsWith('/status')
      ? await handleWakeStatus(projectId, deps)
      : await handleWakeLink(projectId, deps, event.queryStringParameters?.['retry'] === '1');
  } catch (e) {
    console.error('wake-link failed', e);
    return event.rawPath.endsWith('/status')
      ? json(500, { error: { code: 'internal', message: 'Something went wrong.' } })
      : html(500, { kind: 'error', projectName: 'This project', message: 'Something went wrong. Please try again in a minute.' });
  }
}

export const handler = (event: APIGatewayProxyEventV2) => handleWakeRequest(event);
