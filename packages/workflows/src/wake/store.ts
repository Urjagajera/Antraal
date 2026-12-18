import { DeleteCommand, GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  SK_META,
  manifestSk,
  projectPk,
  releaseWakeLockParams,
  type AuditEntry,
  type ManifestRecord,
  type Plan,
  type Project,
  type WakeLock,
} from '@antraal/core';
import { getProject, getWakeLock, isConditionalCheckFailed } from '@antraal/functions/db';
import { DynamoRepo } from '@antraal/functions/repo';

export interface FinishWakeInput {
  projectId: string;
  lockAcquiredAt: string;
  status: 'awake' | 'error';
  currentAppUrl: string | null;
  errorMessage: string | null;
  now: string;
}

/**
 * - 'ok': status written and lock released, together.
 * - 'lock-lost': another wake holds the lock now; nothing was written.
 * - 'status-changed': the project was no longer 'waking'; only our lock was released.
 */
export type FinishWakeOutcome = 'ok' | 'lock-lost' | 'status-changed';

/** DynamoDB access the wake workflow needs (item layout as in packages/functions/src/lib/db.ts). */
export interface WakeStore {
  getProject(projectId: string): Promise<Project | null>;
  getPlan(projectId: string, planId: string): Promise<Plan | null>;
  getManifest(projectId: string, resourceId: string): Promise<ManifestRecord | null>;
  getWakeLock(projectId: string): Promise<WakeLock | null>;
  writeAudit(entry: AuditEntry): Promise<void>;
  /**
   * Sets the final status and releases the lock in one transaction, so the status is never left
   * 'waking' without a lock and a finished wake never overwrites a newer one (wake-link contract).
   */
  finishWake(input: FinishWakeInput): Promise<FinishWakeOutcome>;
}

export class DynamoWakeStore implements WakeStore {
  private readonly repo: DynamoRepo;

  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {
    this.repo = new DynamoRepo(db, table);
  }

  getProject(projectId: string) {
    return getProject(this.db, this.table, projectId);
  }

  getPlan(projectId: string, planId: string) {
    return this.repo.getPlan(projectId, planId);
  }

  getWakeLock(projectId: string) {
    return getWakeLock(this.db, this.table, projectId);
  }

  writeAudit(entry: AuditEntry) {
    return this.repo.writeAudit(entry);
  }

  async getManifest(projectId: string, resourceId: string): Promise<ManifestRecord | null> {
    const res = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { PK: projectPk(projectId), SK: manifestSk(resourceId) }, ConsistentRead: true }),
    );
    if (!res.Item) return null;
    const { PK: _pk, SK: _sk, entity: _e, ...record } = res.Item;
    return record as ManifestRecord;
  }

  async finishWake(input: FinishWakeInput): Promise<FinishWakeOutcome> {
    const release = releaseWakeLockParams(this.table, input.projectId, input.lockAcquiredAt);
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.table,
                Key: { PK: projectPk(input.projectId), SK: SK_META },
                UpdateExpression: 'SET #status = :status, currentAppUrl = :url, errorMessage = :msg, updatedAt = :now',
                ConditionExpression: '#status = :waking',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':status': input.status,
                  ':url': input.currentAppUrl,
                  ':msg': input.errorMessage,
                  ':now': input.now,
                  ':waking': 'waking',
                },
              },
            },
            { Delete: release },
          ],
        }),
      );
      return 'ok';
    } catch (e) {
      if ((e as { name?: string }).name !== 'TransactionCanceledException') throw e;
      const [project, lock] = (e as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? [];
      if (lock?.Code === 'ConditionalCheckFailed') return 'lock-lost';
      if (project?.Code !== 'ConditionalCheckFailed') throw e;
      // Someone else moved the status on; still give our lock back so the next wake can start.
      try {
        await this.db.send(new DeleteCommand(release));
      } catch (deleteError) {
        if (!isConditionalCheckFailed(deleteError)) throw deleteError;
        return 'lock-lost';
      }
      return 'status-changed';
    }
  }
}

/** In-memory version for tests. */
export class MemoryWakeStore implements WakeStore {
  projects = new Map<string, Project>();
  plans = new Map<string, Plan>();
  manifests = new Map<string, ManifestRecord>();
  locks = new Map<string, WakeLock>();
  audits: AuditEntry[] = [];

  async getProject(projectId: string) {
    const p = this.projects.get(projectId);
    return p ? structuredClone(p) : null;
  }
  async getPlan(projectId: string, planId: string) {
    const plan = this.plans.get(planId);
    return plan && plan.projectId === projectId ? structuredClone(plan) : null;
  }
  async getManifest(projectId: string, resourceId: string) {
    const m = this.manifests.get(`${projectId}/${resourceId}`);
    return m ? { ...m } : null;
  }
  async getWakeLock(projectId: string) {
    const l = this.locks.get(projectId);
    return l ? { ...l } : null;
  }
  async writeAudit(entry: AuditEntry) {
    this.audits.push(structuredClone(entry));
  }
  async finishWake(input: FinishWakeInput): Promise<FinishWakeOutcome> {
    const lock = this.locks.get(input.projectId);
    if (lock?.acquiredAt !== input.lockAcquiredAt) return 'lock-lost';
    this.locks.delete(input.projectId);
    const project = this.projects.get(input.projectId);
    if (project?.status !== 'waking') return 'status-changed';
    project.status = input.status;
    project.currentAppUrl = input.currentAppUrl;
    project.errorMessage = input.errorMessage;
    project.updatedAt = input.now;
    return 'ok';
  }
}
