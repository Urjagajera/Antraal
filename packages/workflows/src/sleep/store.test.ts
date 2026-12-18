import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Manifest, ManifestRecord } from '@antraal/core';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { DynamoSleepStore, S3ManifestFiles, type FinishSleepInput } from './store';

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);
const store = () => new DynamoSleepStore(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-south-1' })), 'antraal');

const finishInput = (overrides: Partial<FinishSleepInput> = {}): FinishSleepInput => ({
  projectId: 'p1',
  planId: 'plan1',
  planState: 'completed',
  projectStatus: 'sleeping',
  errorMessage: null,
  now: '2026-12-19T05:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  ddb.reset();
  s3.reset();
});

describe('DynamoSleepStore', () => {
  it('finishes plan and project in one transaction, only from the states the workflow started in', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    expect(await store().finishSleep(finishInput())).toBe('ok');

    const [plan, project] = ddb.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!.map((t) => t.Update!);
    expect(plan).toMatchObject({
      Key: { PK: 'PROJECT#p1', SK: 'PLAN#plan1' },
      ConditionExpression: '#state IN (:approved, :executing)',
      ExpressionAttributeValues: { ':final': 'completed', ':approved': 'approved', ':executing': 'executing' },
    });
    expect(project).toMatchObject({
      Key: { PK: 'PROJECT#p1', SK: 'META' },
      ConditionExpression: '#status = :going',
      UpdateExpression: 'SET #status = :status, errorMessage = :msg, updatedAt = :now, currentAppUrl = :null',
      ExpressionAttributeValues: { ':status': 'sleeping', ':going': 'sleeping-in-progress', ':null': null },
    });
    // wakePlanId belongs to the wake link and is never written here.
    expect(project!.UpdateExpression).not.toContain('wakePlanId');
  });

  it('keeps the app URL when the project stays awake', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await store().finishSleep(finishInput({ planState: 'failed', projectStatus: 'awake' }));
    const project = ddb.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems![1]!.Update!;
    expect(project.UpdateExpression).not.toContain('currentAppUrl');
    expect(project.ExpressionAttributeValues).not.toHaveProperty(':null');
  });

  it('reports a conflict instead of overwriting a plan or project that moved on', async () => {
    ddb.on(TransactWriteCommand).rejects(Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' }));
    expect(await store().finishSleep(finishInput())).toBe('conflict');

    ddb.on(TransactWriteCommand).rejects(Object.assign(new Error('slow down'), { name: 'ThrottlingException' }));
    await expect(store().finishSleep(finishInput())).rejects.toThrow('slow down');
  });

  it('stores manifests in the shared item layout and reads them back consistently', async () => {
    const record = { projectId: 'p1', resourceId: 'i-1', kind: 'ec2-instance', restorePointId: 'ami-1', restorePointState: 'pending', s3Key: 'manifests/p1/i-1.json' } as ManifestRecord;
    ddb.on(PutCommand).resolves({});
    await store().putManifest(record);
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toEqual({ PK: 'PROJECT#p1', SK: 'MANIFEST#i-1', entity: 'manifest', ...record });

    ddb.on(GetCommand).resolves({ Item: { PK: 'PROJECT#p1', SK: 'MANIFEST#i-1', entity: 'manifest', ...record } });
    expect(await store().getManifest('p1', 'i-1')).toEqual(record);
    expect(ddb.commandCalls(GetCommand)[0]!.args[0].input.ConsistentRead).toBe(true);

    ddb.on(UpdateCommand).resolves({});
    await store().setRestorePointState('p1', 'i-1', 'available');
    expect(ddb.commandCalls(UpdateCommand)[0]!.args[0].input).toMatchObject({
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeValues: { ':s': 'available' },
    });
  });
});

describe('S3ManifestFiles', () => {
  it('writes the full manifest as JSON and reads it back', async () => {
    const manifest = { kind: 'ec2-instance', instanceId: 'i-1', amiId: 'ami-1' } as unknown as Manifest;
    const files = new S3ManifestFiles(new S3Client({ region: 'ap-south-1' }), 'bucket');
    s3.on(PutObjectCommand).resolves({});
    await files.put('manifests/p1/i-1.json', manifest);
    expect(s3.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({ Bucket: 'bucket', Key: 'manifests/p1/i-1.json', ContentType: 'application/json' });

    s3.on(GetObjectCommand).resolves({ Body: { transformToString: async () => JSON.stringify(manifest) } as never });
    expect(await files.get('manifests/p1/i-1.json')).toEqual(manifest);

    s3.on(GetObjectCommand).resolves({ Body: { transformToString: async () => '' } as never });
    await expect(files.get('manifests/p1/i-1.json')).rejects.toThrow(/is empty/);
  });
});
