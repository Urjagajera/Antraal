import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { httpProbe } from './probe';
import { DynamoWakeStore, type FinishWakeInput } from './store';

const ddb = mockClient(DynamoDBDocumentClient);
const store = () => new DynamoWakeStore(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-south-1' })), 'antraal');
const input: FinishWakeInput = {
  projectId: 'p1',
  lockAcquiredAt: '2026-12-19T05:00:00.000Z',
  status: 'awake',
  currentAppUrl: 'http://ec2-1-2-3-4.ap-south-1.compute.amazonaws.com/',
  errorMessage: null,
  now: '2026-12-19T05:03:00.000Z',
};
const cancelled = (...codes: string[]) =>
  Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) });

beforeEach(() => ddb.reset());

describe('DynamoWakeStore.finishWake', () => {
  it('writes the status and releases our lock in one transaction', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    expect(await store().finishWake(input)).toBe('ok');
    const [update, del] = ddb.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(update!.Update).toMatchObject({
      Key: { PK: 'PROJECT#p1', SK: 'META' },
      ConditionExpression: '#status = :waking',
      ExpressionAttributeValues: { ':status': 'awake', ':url': input.currentAppUrl, ':msg': null, ':waking': 'waking' },
    });
    // wakePlanId belongs to the wake link and is never written here.
    expect(update!.Update!.UpdateExpression).not.toContain('wakePlanId');
    expect(del!.Delete).toEqual({
      TableName: 'antraal',
      Key: { PK: 'PROJECT#p1', SK: 'LOCK#WAKE' },
      ConditionExpression: 'acquiredAt = :acquiredAt',
      ExpressionAttributeValues: { ':acquiredAt': input.lockAcquiredAt },
    });
  });

  it('writes nothing when another wake holds the lock now', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled('None', 'ConditionalCheckFailed'));
    expect(await store().finishWake(input)).toBe('lock-lost');
    expect(ddb.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it('still releases our lock if the status was changed by someone else', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled('ConditionalCheckFailed', 'None'));
    ddb.on(DeleteCommand).resolves({});
    expect(await store().finishWake(input)).toBe('status-changed');
    expect(ddb.commandCalls(DeleteCommand)[0]!.args[0].input.ConditionExpression).toBe('acquiredAt = :acquiredAt');
  });

  it('lets other errors through for Step Functions to retry', async () => {
    ddb.on(TransactWriteCommand).rejects(Object.assign(new Error('slow down'), { name: 'ThrottlingException' }));
    await expect(store().finishWake(input)).rejects.toThrow('slow down');
  });
});

describe('httpProbe', () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((r) => (server ? server.close(r) : r(null)));
    server = undefined;
  });
  const serve = async (handler: Parameters<typeof createServer>[1]) => {
    server = createServer(handler);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
  };

  it('is healthy on 2xx/3xx and not on 5xx', async () => {
    let status = 200;
    const url = await serve((_req, res) => res.writeHead(status).end('ok'));
    expect(await httpProbe(url)).toEqual({ healthy: true, detail: 'HTTP 200' });
    status = 302;
    expect((await httpProbe(url)).healthy).toBe(true);
    status = 503;
    expect(await httpProbe(url)).toEqual({ healthy: false, detail: 'HTTP 503' });
  });

  it('reports a closed port or a hanging app instead of throwing', async () => {
    const url = await serve(() => {
      /* never answers */
    });
    expect(await httpProbe(url, 200)).toEqual({ healthy: false, detail: 'no answer within 0.2 s' });
    const closed = await httpProbe('http://127.0.0.1:1/health', 500);
    expect(closed.healthy).toBe(false);
    expect(closed.detail).toMatch(/ECONNREFUSED/);
  });
});
