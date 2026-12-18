import type { AuditEntry, Plan, Project, Resource } from '@antraal/core';
import { InvalidCursorError, type Repo } from './repo';

/** In-memory Repo with the same rules as DynamoRepo (conditions, ordering). For tests. */
export class MemoryRepo implements Repo {
  projects = new Map<string, Project>();
  resources = new Map<string, Resource[]>();
  plans = new Map<string, Plan>();
  audit: AuditEntry[] = [];

  private clone<T>(v: T): T {
    return structuredClone(v);
  }

  async listProjects() {
    return [...this.projects.values()].map((p) => this.clone(p)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async getProject(id: string) {
    const p = this.projects.get(id);
    return p ? this.clone(p) : null;
  }
  async getProjectBundle(id: string) {
    const project = this.projects.get(id);
    if (!project) return null;
    return {
      project: this.clone(project),
      resources: this.clone(this.resources.get(id) ?? []),
      plans: [...this.plans.values()].filter((p) => p.projectId === id).map((p) => this.clone(p)),
    };
  }
  async createProject(project: Project, resources: Resource[]) {
    if (this.projects.has(project.projectId)) return 'exists' as const;
    this.projects.set(project.projectId, this.clone(project));
    this.resources.set(project.projectId, this.clone(resources));
    return 'ok' as const;
  }
  async replaceResources(projectId: string, _previous: Resource[], next: Resource[]) {
    this.resources.set(projectId, this.clone(next));
  }
  async putPlan(plan: Plan) {
    this.plans.set(`${plan.projectId}/${plan.planId}`, this.clone(plan));
  }
  async getPlan(projectId: string, planId: string) {
    const p = this.plans.get(`${projectId}/${planId}`);
    return p ? this.clone(p) : null;
  }
  async approve(plan: Plan, nowIso: string, from: Project['status']) {
    const stored = this.plans.get(`${plan.projectId}/${plan.planId}`);
    const project = this.projects.get(plan.projectId);
    if (!stored || stored.state !== 'draft' || !project || project.status !== from) return 'conflict' as const;
    Object.assign(stored, { state: 'approved', approvedAt: plan.approvedAt, approvedBy: plan.approvedBy });
    Object.assign(project, { status: 'sleeping-in-progress', activePlanId: plan.planId, errorMessage: null, updatedAt: nowIso });
    return 'ok' as const;
  }
  async markPlanExecuting(projectId: string, planId: string, executionArn: string) {
    const p = this.plans.get(`${projectId}/${planId}`);
    if (!p || (p.state !== 'approved' && p.state !== 'executing')) throw Object.assign(new Error('condition failed'), { name: 'ConditionalCheckFailedException' });
    Object.assign(p, { state: 'executing', executionArn });
  }
  async markApprovalFailed(projectId: string, planId: string, nowIso: string) {
    const p = this.plans.get(`${projectId}/${planId}`);
    if (p) p.state = 'failed';
    const project = this.projects.get(projectId);
    if (project?.status === 'sleeping-in-progress') Object.assign(project, { status: 'awake', updatedAt: nowIso });
  }
  async writeAudit(entry: AuditEntry) {
    this.audit.push(this.clone(entry));
  }
  private sorted(projectId: string) {
    return this.audit
      .filter((a) => a.projectId === projectId)
      .sort((a, b) => `${a.timestamp}#${a.auditId}`.localeCompare(`${b.timestamp}#${b.auditId}`));
  }
  async listAudit(projectId: string, limit: number, cursor: string | null) {
    const all = this.sorted(projectId).reverse();
    let start = 0;
    if (cursor) {
      start = Number(cursor);
      if (!Number.isInteger(start) || start < 0) throw new InvalidCursorError();
    }
    const entries = all.slice(start, start + limit).map((e) => this.clone(e));
    return { entries, nextCursor: start + limit < all.length ? String(start + limit) : null };
  }
  async auditSince(projectId: string, sinceIso: string) {
    return this.sorted(projectId).filter((a) => a.timestamp >= sinceIso).map((e) => this.clone(e));
  }
}
