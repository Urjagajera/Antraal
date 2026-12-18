import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { SK_META, manifestSk, planSk, projectPk, type AuditEntry, type Manifest, type ManifestRecord, type Plan, type PlanState } from '@antraal/core';
import { DynamoRepo } from '@antraal/functions/repo';
import { WorkflowError } from './errors';

export type FinalPlanState = Extract<PlanState, 'completed' | 'partially-failed' | 'failed'>;
export type FinalProjectStatus = 'sleeping' | 'error' | 'awake';

export interface FinishSleepInput {
  projectId: string;
  planId: string;
  planState: FinalPlanState;
  projectStatus: FinalProjectStatus;
  errorMessage: string | null;
  now: string;
}

/** DynamoDB access the sleep workflow needs (item layout as in packages/functions/src/lib/db.ts). */
export interface SleepStore {
  getPlan(projectId: string, planId: string): Promise<Plan | null>;
  getManifest(projectId: string, resourceId: string): Promise<ManifestRecord | null>;
  putManifest(record: ManifestRecord): Promise<void>;
  setRestorePointState(projectId: string, resourceId: string, state: ManifestRecord['restorePointState']): Promise<void>;
  writeAudit(entry: AuditEntry): Promise<void>;
  /**
   * Plan approved/executing -> final state and project sleeping-in-progress -> final status,
   * atomically. 'conflict' if either moved on in the meantime.
   */
  finishSleep(input: FinishSleepInput): Promise<'ok' | 'conflict'>;
}

/** Full manifest JSON (CLAUDE.md §8: "store the full manifest JSON in S3"). */
export interface ManifestFiles {
  put(key: string, manifest: Manifest): Promise<void>;
  get(key: string): Promise<Manifest>;
}

function strip<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, entity: _e, ...rest } = item;
  return rest as T;
}

export class DynamoSleepStore implements SleepStore {
  private readonly repo: DynamoRepo;

  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {
    this.repo = new DynamoRepo(db, table);
  }

  getPlan(projectId: string, planId: string) {
    return this.repo.getPlan(projectId, planId);
  }

  writeAudit(entry: AuditEntry) {
    return this.repo.writeAudit(entry);
  }

  async getManifest(projectId: string, resourceId: string): Promise<ManifestRecord | null> {
    const res = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { PK: projectPk(projectId), SK: manifestSk(resourceId) }, ConsistentRead: true }),
    );
    return res.Item ? strip<ManifestRecord>(res.Item) : null;
  }

  async putManifest(record: ManifestRecord): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { PK: projectPk(record.projectId), SK: manifestSk(record.resourceId), entity: 'manifest', ...record },
      }),
    );
  }

  async setRestorePointState(projectId: string, resourceId: string, state: ManifestRecord['restorePointState']): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: projectPk(projectId), SK: manifestSk(resourceId) },
        UpdateExpression: 'SET restorePointState = :s',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: { ':s': state },
      }),
    );
  }

  async finishSleep(input: FinishSleepInput): Promise<'ok' | 'conflict'> {
    // Asleep means the old host is gone, so the app URL is cleared; the wake workflow sets a new one.
    const clearUrl = input.projectStatus === 'sleeping' ? ', currentAppUrl = :null' : '';
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.table,
                Key: { PK: projectPk(input.projectId), SK: planSk(input.planId) },
                UpdateExpression: 'SET #state = :final',
                ConditionExpression: '#state IN (:approved, :executing)',
                ExpressionAttributeNames: { '#state': 'state' },
                ExpressionAttributeValues: { ':final': input.planState, ':approved': 'approved', ':executing': 'executing' },
              },
            },
            {
              Update: {
                TableName: this.table,
                Key: { PK: projectPk(input.projectId), SK: SK_META },
                UpdateExpression: `SET #status = :status, errorMessage = :msg, updatedAt = :now${clearUrl}`,
                ConditionExpression: '#status = :going',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':status': input.projectStatus,
                  ':msg': input.errorMessage,
                  ':now': input.now,
                  ':going': 'sleeping-in-progress',
                  ...(clearUrl ? { ':null': null } : {}),
                },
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
}

export class S3ManifestFiles implements ManifestFiles {
  constructor(
    private readonly s3: Pick<S3Client, 'send'>,
    private readonly bucket: string,
  ) {}

  async put(key: string, manifest: Manifest): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: JSON.stringify(manifest, null, 2),
        ContentType: 'application/json',
      }),
    );
  }

  async get(key: string): Promise<Manifest> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const text = await res.Body?.transformToString();
    if (!text) throw new WorkflowError(`Manifest ${key} is empty.`);
    return JSON.parse(text) as Manifest;
  }
}

/** In-memory versions for tests. */
export class MemorySleepStore implements SleepStore {
  plans = new Map<string, Plan>();
  manifests = new Map<string, ManifestRecord>();
  audits: AuditEntry[] = [];
  projects = new Map<string, { status: string; errorMessage: string | null; currentAppUrl: string | null; updatedAt?: string }>();

  async getPlan(projectId: string, planId: string) {
    const plan = this.plans.get(planId);
    return plan && plan.projectId === projectId ? structuredClone(plan) : null;
  }
  async getManifest(projectId: string, resourceId: string) {
    const m = this.manifests.get(`${projectId}/${resourceId}`);
    return m ? { ...m } : null;
  }
  async putManifest(record: ManifestRecord) {
    this.manifests.set(`${record.projectId}/${record.resourceId}`, { ...record });
  }
  async setRestorePointState(projectId: string, resourceId: string, state: ManifestRecord['restorePointState']) {
    const m = this.manifests.get(`${projectId}/${resourceId}`);
    if (!m) throw new Error(`no manifest for ${resourceId}`);
    m.restorePointState = state;
  }
  async writeAudit(entry: AuditEntry) {
    this.audits.push(structuredClone(entry));
  }
  async finishSleep(input: FinishSleepInput) {
    const plan = this.plans.get(input.planId);
    const project = this.projects.get(input.projectId);
    if (!plan || !['approved', 'executing'].includes(plan.state) || project?.status !== 'sleeping-in-progress') return 'conflict';
    plan.state = input.planState;
    project.status = input.projectStatus;
    project.errorMessage = input.errorMessage;
    project.updatedAt = input.now;
    if (input.projectStatus === 'sleeping') project.currentAppUrl = null;
    return 'ok';
  }
}

export class MemoryManifestFiles implements ManifestFiles {
  files = new Map<string, string>();
  async put(key: string, manifest: Manifest) {
    this.files.set(key, JSON.stringify(manifest));
  }
  async get(key: string) {
    const text = this.files.get(key);
    if (!text) throw new WorkflowError(`Manifest ${key} not found.`);
    return JSON.parse(text) as Manifest;
  }
}
