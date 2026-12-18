import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '@antraal/core';
import { handleWakeRequest, safeAppUrl, type WakeDeps } from './handler';
import { escapeHtml, renderWakePage } from './page';

const ddb = mockClient(DynamoDBDocumentClient);
const sfn = mockClient(SFNClient);
const NOW = new Date('2026-12-19T10:00:00Z');

const project = (overrides: Partial<Project> = {}): Project => ({
  projectId: 'notes',
  name: 'Notes app',
  status: 'sleeping',
  appScheme: 'http',
  appPort: 80,
  appPath: '/',
  healthCheckPort: 80,
  healthCheckPath: '/',
  currentAppUrl: null,
  activePlanId: 'plan1',
  autoSleepHours: null,
  lastVisitAt: null,
  errorMessage: null,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
  ...overrides,
});

const deps = (): WakeDeps => ({
  db: DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-south-1' })),
  sfn: new SFNClient({ region: 'ap-south-1' }),
  table: 'antraal',
  stateMachineArn: 'arn:aws:states:ap-south-1:123456789012:stateMachine:WakeProject',
  now: () => NOW,
});

const visit = (id = 'notes') => handleWakeRequest({ rawPath: `/w/${id}`, pathParameters: { projectId: id } }, deps());
const retry = (id = 'notes') =>
  handleWakeRequest({ rawPath: `/w/${id}`, pathParameters: { projectId: id }, queryStringParameters: { retry: '1' } }, deps());
const status = (id = 'notes') => handleWakeRequest({ rawPath: `/w/${id}/status`, pathParameters: { projectId: id } }, deps());

const HELD_LOCK = { acquiredAt: NOW.toISOString(), expiresAt: NOW.getTime() / 1000 + 600 };

/** A tiny fake table that enforces the wake lock's condition like DynamoDB would. */
function fakeTable(p: Project, initialLock: Record<string, unknown> | null = null) {
  let lock = initialLock;
  const audits: Array<Record<string, unknown>> = [];
  ddb.on(GetCommand).callsFake((input: { Key: { SK: string } }) => {
    if (input.Key.SK === 'META') return { Item: { PK: 'PROJECT#notes', SK: 'META', entity: 'project', ...p } };
    if (input.Key.SK === 'LOCK#WAKE') return { Item: lock ?? undefined };
    return {};
  });
  ddb.on(PutCommand).callsFake((input: { Item: Record<string, unknown>; ExpressionAttributeValues?: Record<string, number> }) => {
    if (input.Item['SK'] === 'LOCK#WAKE') {
      const now = input.ExpressionAttributeValues![':now']!;
      if (lock && (lock['expiresAt'] as number) >= now) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
      lock = input.Item;
      return {};
    }
    audits.push(input.Item);
    return {};
  });
  ddb.on(UpdateCommand).callsFake((input: { UpdateExpression: string; ExpressionAttributeValues: Record<string, string | null> }) => {
    const v = input.ExpressionAttributeValues;
    if (input.UpdateExpression.includes('#s = :to')) {
      if (p.status !== v[':from']) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      Object.assign(p, { status: v[':to'], errorMessage: v[':msg'], wakePlanId: v[':plan'] });
    }
    return {};
  });
  ddb.on(DeleteCommand).callsFake(() => {
    lock = null;
    return {};
  });
  return { audits, getLock: () => lock };
}

beforeEach(() => {
  ddb.reset();
  sfn.reset();
  sfn.on(StartExecutionCommand).resolves({ executionArn: 'arn:exec:1', startDate: NOW });
});

describe('wake link (public)', () => {
  it('redirects straight to the app when awake, and records the visit', async () => {
    fakeTable(project({ status: 'awake', currentAppUrl: 'http://ec2-13-0-0-1.ap-south-1.compute.amazonaws.com/' }));
    const res = await visit();
    expect(res.statusCode).toBe(302);
    expect(res.headers?.['location']).toBe('http://ec2-13-0-0-1.ap-south-1.compute.amazonaws.com/');
    const visitUpdate = ddb.commandCalls(UpdateCommand).find((c) => c.args[0].input.UpdateExpression === 'SET lastVisitAt = :t');
    expect(visitUpdate).toBeDefined();
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('when asleep: starts one wake, shows the waking page, writes an audit entry', async () => {
    const p = project();
    const t = fakeTable(p);
    const res = await visit();
    expect(res.statusCode).toBe(200);
    expect(res.headers?.['content-type']).toContain('text/html');
    expect(res.body).toContain('Waking up Notes app');
    const start = sfn.commandCalls(StartExecutionCommand)[0]!.args[0].input;
    expect(JSON.parse(start.input!)).toEqual({ projectId: 'notes', lockAcquiredAt: NOW.toISOString() });
    expect(p.status).toBe('waking');
    expect(t.audits).toEqual([expect.objectContaining({ action: 'StartWake', result: 'success', actor: 'wake-link' })]);
  });

  it('five visits at once start only one wake (safety rule 7)', async () => {
    fakeTable(project());
    // The fake keeps status 'sleeping' for parallel visits that read it before the update.
    const results = await Promise.all([visit(), visit(), visit(), visit(), visit()]);
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(1);
  });

  it('releases the lock and shows a friendly error if the workflow cannot start', async () => {
    sfn.on(StartExecutionCommand).rejects(new Error('AccessDenied'));
    const t = fakeTable(project());
    const res = await visit();
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain('Could not start waking up');
    expect(res.body).not.toContain('AccessDenied');
    expect(t.getLock()).toBeNull();
    expect(t.audits).toEqual([expect.objectContaining({ result: 'failure', details: 'AccessDenied' })]);
  });

  it('keeps the lock when bookkeeping fails after the wake has started', async () => {
    const t = fakeTable(project());
    ddb.on(UpdateCommand, { UpdateExpression: 'SET executionArn = :arn' }).rejects(new Error('Throttled'));
    expect((await visit()).statusCode).toBe(200);
    expect(t.getLock()).not.toBeNull();
    await visit();
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(1);
  });

  it('puts the status back if the workflow cannot start', async () => {
    sfn.on(StartExecutionCommand).rejects(new Error('AccessDenied'));
    const p = project();
    fakeTable(p);
    await visit();
    expect(p.status).toBe('sleeping');
  });

  it('"Try again" after a failed wake starts exactly one new wake and redirects to the plain link', async () => {
    const p = project({ status: 'error', wakePlanId: 'plan1', errorMessage: 'No answer.' });
    fakeTable(p);
    expect((await visit()).body).toContain('href="?retry=1"');
    const [a, b] = await Promise.all([retry(), retry()]);
    expect(a!.statusCode).toBe(303);
    expect(a!.headers?.['location']).toBe('./notes');
    expect(b!.statusCode).toBe(303);
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(1);
    expect(p).toMatchObject({ status: 'waking', errorMessage: null });
  });

  it('never wakes on top of a failed sleep (the old instance may still run)', async () => {
    const p = project({ status: 'error', wakePlanId: 'plan0', errorMessage: 'Sleep failed.' });
    fakeTable(p);
    expect((await visit()).body).not.toContain('retry=1');
    await retry();
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(0);
    expect(p.status).toBe('error');
  });

  it('treats waking without a valid lock as a failed wake that can be retried', async () => {
    const p = project({ status: 'waking', wakePlanId: 'plan1' });
    fakeTable(p, { acquiredAt: '2026-12-19T09:00:00.000Z', expiresAt: NOW.getTime() / 1000 - 10 });
    const res = await visit();
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain('href="?retry=1"');
    expect(JSON.parse((await status()).body!)).toMatchObject({ status: 'error', estimatedSecondsLeft: null });
    await retry();
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(1);
  });

  it('while waking, shows progress without starting another wake', async () => {
    fakeTable(project({ status: 'waking' }), HELD_LOCK);
    const res = await visit();
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Waking up');
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });

  it('shows the error page for a failed wake and 404 for unknown or bad IDs', async () => {
    fakeTable(project({ status: 'error', errorMessage: 'Health check failed: no answer on port 80 after 5 minutes.' }));
    const err = await visit();
    expect(err.statusCode).toBe(503);
    expect(err.body).toContain('Health check failed');

    ddb.reset();
    ddb.on(GetCommand).resolves({});
    expect((await visit('missing')).statusCode).toBe(404);
    expect((await visit('../etc')).statusCode).toBe(404);
  });

  it('never redirects to a non-http URL', async () => {
    fakeTable(project({ status: 'awake', currentAppUrl: 'javascript:alert(1)' }));
    const res = await visit();
    expect(res.statusCode).toBe(503);
    expect(safeAppUrl('https://x.test/a')).toBe('https://x.test/a');
    expect(safeAppUrl('ftp://x')).toBeNull();
  });
});

describe('wake status (polled by the page)', () => {
  it('reports waking with time left, then the app URL once awake', async () => {
    const p = project({ status: 'waking' });
    fakeTable(p, HELD_LOCK);
    let body = JSON.parse((await status()).body!);
    expect(body).toMatchObject({ projectName: 'Notes app', status: 'waking', appUrl: null });
    expect(typeof body.estimatedSecondsLeft).toBe('number');

    p.status = 'awake';
    p.currentAppUrl = 'http://13.0.0.2/';
    body = JSON.parse((await status()).body!);
    expect(body).toMatchObject({ status: 'awake', appUrl: 'http://13.0.0.2/', estimatedSecondsLeft: null });
  });

  it('does not start a wake (only the link does)', async () => {
    fakeTable(project());
    await status();
    expect(sfn.commandCalls(StartExecutionCommand)).toHaveLength(0);
  });
});

describe('wake page HTML', () => {
  it('escapes the project name', () => {
    const html = renderWakePage({ kind: 'waking', projectName: '<script>x</script>', secondsLeft: 100 });
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(escapeHtml(`"'&`)).toBe('&quot;&#39;&amp;');
  });

  it('works without JavaScript (refresh) and is not indexed', () => {
    const html = renderWakePage({ kind: 'waking', projectName: 'Notes', secondsLeft: 100 });
    expect(html).toContain('http-equiv="refresh"');
    expect(html).toContain('noindex');
  });
});
