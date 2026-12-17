import type {
  ApprovePlanResponse,
  CreatePlanResponse,
  CreateProjectRequest,
  DiscoveryRequest,
  DiscoveryResponse,
  GetProjectResponse,
  ListAuditResponse,
  ListProjectsResponse,
  Plan,
  ProgressResponse,
} from '@antraal/core';

/** Everything the dashboard needs from the backend. Two implementations: mock and HTTP. */
export interface AntraalApi {
  /** 'mock' = demo data in this browser, nothing touches AWS. 'http' = the deployed API. */
  readonly mode: 'mock' | 'http';
  listProjects(): Promise<ListProjectsResponse>;
  getProject(projectId: string): Promise<GetProjectResponse>;
  discover(request: DiscoveryRequest): Promise<DiscoveryResponse>;
  createProject(request: CreateProjectRequest): Promise<{ projectId: string }>;
  createPlan(projectId: string): Promise<CreatePlanResponse>;
  getPlan(projectId: string, planId: string): Promise<Plan>;
  approvePlan(projectId: string, planId: string): Promise<ApprovePlanResponse>;
  /** Live sleep progress per resource (CLAUDE.md §10.5). */
  getProgress(projectId: string): Promise<ProgressResponse>;
  /** Audit log, newest first. Pass the previous page's nextCursor for more. */
  listAudit(projectId: string, cursor?: string | null): Promise<ListAuditResponse>;
}

/** An error the UI can show as-is. */
export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}
