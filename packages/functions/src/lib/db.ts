import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  DEFAULT_TABLE_NAME,
  REGION,
  SK_META,
  SK_WAKE_LOCK,
  auditSk,
  projectPk,
  type AuditEntry,
  type Project,
  type WakeLock,
} from '@antraal/core';

/**
 * Item layout in the single table: { PK, SK, entity, ...fields of the core type }.
 * e.g. a project is { PK: 'PROJECT#<id>', SK: 'META', entity: 'project', ...Project }.
 */

let doc: DynamoDBDocumentClient | undefined;
export function docClient(): DynamoDBDocumentClient {
  doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env['AWS_REGION'] ?? REGION }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  return doc;
}

export function tableName(): string {
  return process.env['TABLE_NAME'] ?? DEFAULT_TABLE_NAME;
}

function stripKeys<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, entity: _entity, ...rest } = item;
  return rest as T;
}

export async function getProject(db: DynamoDBDocumentClient, table: string, projectId: string): Promise<Project | null> {
  const res = await db.send(new GetCommand({ TableName: table, Key: { PK: projectPk(projectId), SK: SK_META }, ConsistentRead: true }));
  return res.Item ? stripKeys<Project>(res.Item) : null;
}

export async function getWakeLock(db: DynamoDBDocumentClient, table: string, projectId: string): Promise<WakeLock | null> {
  const res = await db.send(new GetCommand({ TableName: table, Key: { PK: projectPk(projectId), SK: SK_WAKE_LOCK }, ConsistentRead: true }));
  return res.Item ? stripKeys<WakeLock>(res.Item) : null;
}

/** Safety rule 6: every action is written to the audit log. */
export async function writeAudit(db: DynamoDBDocumentClient, table: string, entry: Omit<AuditEntry, 'auditId'> & { auditId?: string }) {
  const auditId = entry.auditId ?? crypto.randomUUID();
  await db.send(
    new PutCommand({
      TableName: table,
      Item: { PK: projectPk(entry.projectId), SK: auditSk(entry.timestamp, auditId), entity: 'audit', ...entry, auditId },
    }),
  );
}

export function isConditionalCheckFailed(e: unknown): boolean {
  return (e as { name?: string })?.name === 'ConditionalCheckFailedException';
}
