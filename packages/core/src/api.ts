import type {
  AppScheme,
  AuditEntry,
  Plan,
  Project,
  ProjectStatus,
  Resource,
} from './types';

/**
 * HTTP API contract between the dashboard (Urja) and the deployed API (Krisha wires routes in CDK).
 * All dashboard routes need a Cognito JWT. Wake routes are public.
 */
export const API_ROUTES = {
  listProjects: 'GET /projects',
  createProject: 'POST /projects',
  getProject: 'GET /projects/{projectId}',
  runDiscovery: 'POST /discovery',
  createPlan: 'POST /projects/{projectId}/plans',
  getPlan: 'GET /projects/{projectId}/plans/{planId}',
  approvePlan: 'POST /projects/{projectId}/plans/{planId}/approve',
  getProgress: 'GET /projects/{projectId}/progress',
  listAudit: 'GET /projects/{projectId}/audit',
  /** Public: redirect if awake, else serve the wake page and start a wake. */
  wakeLink: 'GET /w/{projectId}',
  /** Public: polled by the wake page. */
  wakeStatus: 'GET /w/{projectId}/status',
} as const;

export type ApiRoute = (typeof API_ROUTES)[keyof typeof API_ROUTES];

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export type DiscoverySource =
  | { mode: 'stack'; stackName: string }
  | { mode: 'tag'; tagKey: string; tagValue: string }
  | { mode: 'cloudtrail'; startTime: string; endTime: string };

export interface DiscoveryRequest {
  sources: DiscoverySource[];
}

export interface DiscoveryResponse {
  /** Resources found, without projectId yet (assigned on project creation). */
  resources: Omit<Resource, 'projectId'>[];
  /** Antraal's own resources that were found and skipped (safety rule 4). */
  skippedSystemResourceCount: number;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export interface CreateProjectRequest {
  name: string;
  appScheme: AppScheme;
  appPort: number;
  appPath: string;
  healthCheckPort: number;
  healthCheckPath: string;
  /** The resource list after the user reviewed and edited the discovery result. */
  resources: Omit<Resource, 'projectId'>[];
}

export interface ProjectSummary {
  projectId: string;
  name: string;
  status: ProjectStatus;
  estMonthlyCostAwake: number | null;
  estMonthlyCostAsleep: number | null;
  wakeLinkPath: string;
  currentAppUrl: string | null;
}

export interface ListProjectsResponse {
  projects: ProjectSummary[];
}

export interface GetProjectResponse {
  project: Project;
  resources: Resource[];
  latestPlan: Plan | null;
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

export interface CreatePlanResponse {
  plan: Plan;
}

export interface ApprovePlanResponse {
  plan: Plan;
  executionArn: string;
}

// ---------------------------------------------------------------------------
// Progress and audit
// ---------------------------------------------------------------------------

export type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';

export interface ResourceProgress {
  resourceId: string;
  step: string;
  status: StepStatus;
  message: string | null;
  updatedAt: string;
}

export interface ProgressResponse {
  projectStatus: ProjectStatus;
  executionArn: string | null;
  executionStatus: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'ABORTED' | null;
  resources: ResourceProgress[];
}

export interface ListAuditResponse {
  entries: AuditEntry[];
  /** Pass back as ?cursor= for the next page; null when done. */
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Wake (public)
// ---------------------------------------------------------------------------

export interface WakeStatusResponse {
  projectName: string;
  status: ProjectStatus;
  /** Set once the health check has passed; the wake page redirects here. */
  appUrl: string | null;
  /** Friendly message for the wake page, e.g. why the health check failed. */
  message: string | null;
  /** Rough seconds left, for the progress bar. */
  estimatedSecondsLeft: number | null;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface ApiError {
  error: {
    code:
      | 'bad-request'
      | 'unauthorized'
      | 'not-found'
      | 'conflict'
      | 'not-in-approved-plan'
      | 'system-resource'
      | 'internal';
    message: string;
  };
}
