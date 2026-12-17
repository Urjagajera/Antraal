import {
  SLEEP_STEPS,
  stepsForAction,
  type AuditEntry,
  type Plan,
  type ProgressResponse,
  type ProjectStatus,
  type ResourceProgress,
  type SleepStep,
} from '@antraal/core';

/** Actor the sleep workflow uses for its per-step audit entries. */
export const SLEEP_WORKFLOW_ACTOR = 'workflow:sleep';

/**
 * Builds the progress view from the sleep workflow's audit entries (one per finished step,
 * action = step name). A resource whose last finished step was not its final step is shown
 * running on the next step while the execution runs.
 */
export function buildProgress(input: {
  plan: Plan | null;
  projectStatus: ProjectStatus;
  audits: AuditEntry[];
  executionStatus: ProgressResponse['executionStatus'];
}): ProgressResponse {
  const { plan, audits, executionStatus } = input;
  if (!plan || plan.state === 'draft') {
    return { projectStatus: input.projectStatus, executionArn: null, executionStatus: null, resources: [] };
  }
  const running = executionStatus === 'RUNNING';
  const stepAudits = audits.filter(
    (a) => a.actor === SLEEP_WORKFLOW_ACTOR && a.resourceId && (SLEEP_STEPS as readonly string[]).includes(a.action),
  );

  const resources = plan.actions.flatMap((action): ResourceProgress[] => {
    const steps = stepsForAction(action.kind);
    if (steps.length === 0) return [];
    const mine = stepAudits.filter((a) => a.resourceId === action.resourceId);
    const last = mine[mine.length - 1];
    if (!last) {
      return [{ resourceId: action.resourceId, step: steps[0]!, status: running ? 'pending' : 'skipped', message: null, updatedAt: plan.approvedAt ?? '' }];
    }
    const step = last.action as SleepStep;
    if (last.result === 'failure') {
      return [{ resourceId: action.resourceId, step, status: 'failed', message: last.details, updatedAt: last.timestamp }];
    }
    if (last.result === 'skipped') {
      return [{ resourceId: action.resourceId, step, status: 'skipped', message: last.details, updatedAt: last.timestamp }];
    }
    const i = steps.indexOf(step);
    const next = steps[i + 1];
    if (next && running) {
      return [{ resourceId: action.resourceId, step: next, status: 'running', message: null, updatedAt: last.timestamp }];
    }
    return [{ resourceId: action.resourceId, step, status: next ? 'skipped' : 'succeeded', message: null, updatedAt: last.timestamp }];
  });

  return { projectStatus: input.projectStatus, executionArn: plan.executionArn, executionStatus, resources };
}
