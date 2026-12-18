import type { Project } from './types';

type State = Pick<Project, 'status' | 'activePlanId' | 'wakePlanId'>;

/** A wake was started for the last sleep, so that sleep is wakeable (see Project.wakePlanId). */
export function canRetryWake(project: State): boolean {
  return project.activePlanId !== null && project.wakePlanId === project.activePlanId;
}

/**
 * A sleep can be planned while awake, and after a *failed sleep* (the instance may still run).
 * Not after a failed wake: a new plan would replace the one the wake link needs to try again.
 */
export function canPlanSleep(project: State): boolean {
  return project.status === 'awake' || (project.status === 'error' && !canRetryWake(project));
}
