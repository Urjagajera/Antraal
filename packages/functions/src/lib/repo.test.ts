import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '@antraal/core';
import { demoProject, ec2 } from '../../../core/src/testFixtures';
import { DynamoRepo } from './repo';

const ddb = mockClient(DynamoDBDocumentClient);
const repo = () => new DynamoRepo(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-south-1' })), 'antraal');
const project = { projectId: 'demo', name: 'Notes' } as Project;

beforeEach(() => {
  ddb.reset();
  ddb.on(GetCommand).resolves({});
  ddb.on(PutCommand).resolves({});
  ddb.on(BatchWriteCommand).resolves({});
});

describe('DynamoRepo', () => {
  it('does not create the project item when saving its resources fails', async () => {
    ddb.on(BatchWriteCommand).rejects(new Error('Throttled'));
    await expect(repo().createProject(project, demoProject())).rejects.toThrow('Throttled');
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('never writes resources into an existing project', async () => {
    ddb.on(GetCommand).resolves({ Item: { PK: 'PROJECT#demo', SK: 'META', projectId: 'demo' } });
    expect(await repo().createProject(project, demoProject())).toBe('exists');
    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(0);
  });

  it('replaceResources saves the new list and deletes only what is gone', async () => {
    await repo().replaceResources('demo', [ec2(), ec2({ resourceId: 'i-keep' })], [ec2({ resourceId: 'i-keep' })]);
    const requests = ddb.commandCalls(BatchWriteCommand).flatMap((c) => c.args[0].input.RequestItems!['antraal']!);
    expect(requests.filter((r) => r.PutRequest).map((r) => r.PutRequest!.Item!['SK'])).toEqual(['RES#ec2-instance#i-keep']);
    expect(requests.filter((r) => r.DeleteRequest).map((r) => r.DeleteRequest!.Key!['SK'])).toEqual(['RES#ec2-instance#i-app']);
  });
});
