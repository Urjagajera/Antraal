import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import {
  SK_META,
  SK_PREFIX,
  auditSk,
  planSk,
  projectPk,
  resourceSk,
  type AuditEntry,
  type Plan,
  type Project,
  type ProjectStatus,
  type Resource,
} from '@antraal/core';
import { isConditionalCheckFailed } from './db';

/**
 * Storage used by the projects and planner Lambdas. The DynamoDB implementation is below;
 * tests use MemoryRepo. Item layout: { PK, SK, entity, ...fields } (see lib/db.ts).
 */
export interface Repo {
  listProjects(): Promise<Project[]>;
  getProject(projectId: string): Promise<Project | null>;
  /** Project with its resources and plans (no audit entries). */
  getProjectBundle(projectId: string): Promise<{ project: Project; resources: Resource[]; plans: Plan[] } | null>;
  /** Fails with 'exists' if the project ID is taken. */
  createProject(project: Project, resources: Resource[]): Promise<'ok' | 'exists'>;
  /** Saves the current resource list: `next` is written, then anything only in `previous` is removed. */
  replaceResources(projectId: string, previous: Resource[], next: Resource[]): Promise<void>;
  putPlan(plan: Plan): Promise<void>;
  getPlan(projectId: string, planId: string): Promise<Plan | null>;
  /**
   * Atomically: plan draft -> approved, project `from` -> sleeping-in-progress (activePlanId set).
   * Returns 'conflict' if either condition no longer holds (double click, status changed).
   */
  approve(plan: Plan, nowIso: string, from: ProjectStatus): Promise<'ok' | 'conflict'>;
  markPlanExecuting(projectId: string, planId: string, executionArn: string): Promise<void>;
  /** The sleep could not start: plan failed, project back to awake. */
  markApprovalFailed(projectId: string, planId: string, nowIso: string): Promise<void>;
  writeAudit(entry: AuditEntry): Promise<void>;
  /** Newest first. Cursor is opaque. */
  listAudit(projectId: string, limit: number, cursor: string | null): Promise<{ entries: AuditEntry[]; nextCursor: string | null }>;
  /** Oldest first, entries at or after `sinceIso`. */
  auditSince(projectId: string, sinceIso: string): Promise<AuditEntry[]>;
}

type Item = Record<string, unknown>;
type WriteRequest = { PutRequest: { Item: Item } } | { DeleteRequest: { Key: Item } };

function strip<T>(item: Item): T {
  const { PK: _pk, SK: _sk, entity: _e, ...rest } = item;
  return rest as T;
}

export function encodeCursor(key: Record<string, unknown> | undefined): string | null {
  return key ? Buffer.from(JSON.stringify(key)).toString('base64url') : null;
}

export function decodeCursor(cursor: string | null, projectId: string): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
    // Only accept keys inside this project's partition.
    if (key['PK'] !== projectPk(projectId) || typeof key['SK'] !== 'string' || !key['SK'].startsWith(SK_PREFIX.audit)) {
      throw new Error('bad cursor');
    }
    return { PK: key['PK'], SK: key['SK'] };
  } catch {
    throw new InvalidCursorError();
  }
}

export class InvalidCursorError extends Error {
  constructor() {
    super('Invalid cursor.');
    this.name = 'InvalidCursorError';
  }
}

export class DynamoRepo implements Repo {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async listProjects(): Promise<Project[]> {
    // Scan is fine at hackathon scale (one admin, a handful of projects).
    const out: Project[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const res = await this.db.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: 'SK = :meta',
          ExpressionAttributeValues: { ':meta': SK_META },
          ExclusiveStartKey: start,
        }),
      );
      out.push(...(res.Items ?? []).map((i) => strip<Project>(i)));
      start = res.LastEvaluatedKey;
    } while (start);
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getProject(projectId: string): Promise<Project | null> {
    const res = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { PK: projectPk(projectId), SK: SK_META }, ConsistentRead: true }),
    );
    return res.Item ? strip<Project>(res.Item) : null;
  }

  async getProjectBundle(projectId: string) {
    const items: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const res = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'PK = :pk',
          FilterExpression: '#entity <> :audit',
          ExpressionAttributeNames: { '#entity': 'entity' },
          ExpressionAttributeValues: { ':pk': projectPk(projectId), ':audit': 'audit' },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(res.Items ?? []));
      start = res.LastEvaluatedKey;
    } while (start);
    const meta = items.find((i) => i['SK'] === SK_META);
    if (!meta) return null;
    return {
      project: strip<Project>(meta),
      resources: items.filter((i) => String(i['SK']).startsWith(SK_PREFIX.resource)).map((i) => strip<Resource>(i)),
      plans: items.filter((i) => String(i['SK']).startsWith(SK_PREFIX.plan)).map((i) => strip<Plan>(i)),
    };
  }

  async createProject(project: Project, resources: Resource[]): Promise<'ok' | 'exists'> {
    if (await this.getProject(project.projectId)) return 'exists';
    // Resources first, the project item last: a half-saved project never shows up in the list.
    await this.putResources(project.projectId, resources);
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { PK: projectPk(project.projectId), SK: SK_META, entity: 'project', ...project },
          ConditionExpression: 'attribute_not_exists(PK)',
        }),
      );
    } catch (e) {
      if (isConditionalCheckFailed(e)) return 'exists';
      throw e;
    }
    return 'ok';
  }

  async replaceResources(projectId: string, previous: Resource[], next: Resource[]): Promise<void> {
    await this.putResources(projectId, next);
    const keep = new Set(next.map((r) => resourceSk(r.type, r.resourceId)));
    const gone = previous.map((r) => resourceSk(r.type, r.resourceId)).filter((sk) => !keep.has(sk));
    await this.batchWrite(gone.map((SK) => ({ DeleteRequest: { Key: { PK: projectPk(projectId), SK } } })));
  }

  private putResources(projectId: string, resources: Resource[]): Promise<void> {
    return this.batchWrite(
      resources.map((r) => ({
        PutRequest: { Item: { PK: projectPk(projectId), SK: resourceSk(r.type, r.resourceId), entity: 'resource', ...r } },
      })),
    );
  }

  private async batchWrite(requests: WriteRequest[]): Promise<void> {
    for (let i = 0; i < requests.length; i += 25) {
      let batch: WriteRequest[] | undefined = requests.slice(i, i + 25);
      for (let attempt = 0; batch && batch.length > 0; attempt++) {
        if (attempt > 5) throw new Error('Could not save all resources (DynamoDB kept throttling).');
        if (attempt > 0) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        const res = await this.db.send(new BatchWriteCommand({ RequestItems: { [this.table]: batch } }));
        batch = res.UnprocessedItems?.[this.table] as WriteRequest[] | undefined;
      }
    }
  }

  async putPlan(plan: Plan): Promise<void> {
    await this.db.send(
      new PutCommand({ TableName: this.table, Item: { PK: projectPk(plan.projectId), SK: planSk(plan.planId), entity: 'plan', ...plan } }),
    );
  }

  async getPlan(projectId: string, planId: string): Promise<Plan | null> {
    const res = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { PK: projectPk(projectId), SK: planSk(planId) }, ConsistentRead: true }),
    );
    return res.Item ? strip<Plan>(res.Item) : null;
  }

  async approve(plan: Plan, nowIso: string, from: ProjectStatus): Promise<'ok' | 'conflict'> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.table,
                Key: { PK: projectPk(plan.projectId), SK: planSk(plan.planId) },
                UpdateExpression: 'SET #state = :approved, approvedAt = :at, approvedBy = :by',
                ConditionExpression: '#state = :draft',
                ExpressionAttributeNames: { '#state': 'state' },
                ExpressionAttributeValues: { ':approved': 'approved', ':draft': 'draft', ':at': plan.approvedAt, ':by': plan.approvedBy },
              },
            },
            {
              Update: {
                TableName: this.table,
                Key: { PK: projectPk(plan.projectId), SK: SK_META },
                UpdateExpression: 'SET #status = :going, activePlanId = :plan, errorMessage = :none, updatedAt = :now',
                ConditionExpression: '#status = :from',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: { ':going': 'sleeping-in-progress', ':from': from, ':none': null, ':plan': plan.planId, ':now': nowIso },
              },
            },
          ],
        }),
      );
      return 'ok';
    } catch (e) {
      if ((e as { name?: string }).name === 'TransactionCanceledException') return 'conflict';
      throw e;
    }
  }

  async markPlanExecuting(projectId: string, planId: string, executionArn: string): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: projectPk(projectId), SK: planSk(planId) },
        UpdateExpression: 'SET #state = :executing, executionArn = :arn',
        // The workflow may already have set 'executing' itself; the ARN must still be saved.
        ConditionExpression: '#state IN (:approved, :executing)',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':executing': 'executing', ':approved': 'approved', ':arn': executionArn },
      }),
    );
  }

  async markApprovalFailed(projectId: string, planId: string, nowIso: string): Promise<void> {
    await this.db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.table,
              Key: { PK: projectPk(projectId), SK: planSk(planId) },
              UpdateExpression: 'SET #state = :failed',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: { ':failed': 'failed' },
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: { PK: projectPk(projectId), SK: SK_META },
              UpdateExpression: 'SET #status = :awake, updatedAt = :now',
              ConditionExpression: '#status = :going',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':awake': 'awake', ':going': 'sleeping-in-progress', ':now': nowIso },
            },
          },
        ],
      }),
    );
  }

  async writeAudit(entry: AuditEntry): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { PK: projectPk(entry.projectId), SK: auditSk(entry.timestamp, entry.auditId), entity: 'audit', ...entry },
      }),
    );
  }

  async listAudit(projectId: string, limit: number, cursor: string | null) {
    const res = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :audit)',
        ExpressionAttributeValues: { ':pk': projectPk(projectId), ':audit': SK_PREFIX.audit },
        ScanIndexForward: false,
        Limit: limit,
        ExclusiveStartKey: decodeCursor(cursor, projectId),
      }),
    );
    return { entries: (res.Items ?? []).map((i) => strip<AuditEntry>(i)), nextCursor: encodeCursor(res.LastEvaluatedKey) };
  }

  async auditSince(projectId: string, sinceIso: string): Promise<AuditEntry[]> {
    const out: AuditEntry[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const res = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
          ExpressionAttributeValues: { ':pk': projectPk(projectId), ':from': `${SK_PREFIX.audit}${sinceIso}`, ':to': `${SK_PREFIX.audit}￿` },
          ExclusiveStartKey: start,
        }),
      );
      out.push(...(res.Items ?? []).map((i) => strip<AuditEntry>(i)));
      start = res.LastEvaluatedKey;
    } while (start);
    return out;
  }
}
