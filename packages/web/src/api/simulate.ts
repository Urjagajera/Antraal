import { stepsForAction, type AuditEntry, type Plan, type ResourceProgress, type SleepStep } from '@antraal/core';

/**
 * Demo mode only: a time-based simulation of the sleep workflow, so the progress page can be
 * built and shown without AWS. The UI labels it "simulated". Real progress comes from the API.
 */

const STEP_SECONDS: Record<string, Partial<Record<SleepStep, number>>> = {
  'ec2-image-and-terminate': { 'save-config': 2, 'create-restore-point': 3, 'restore-point-ready': 8, delete: 3 },
  'ebs-snapshot-and-delete': { 'save-config': 1, 'create-restore-point': 2, 'restore-point-ready': 4, delete: 2 },
  'rds-snapshot-and-delete': { 'save-config': 1, 'create-restore-point': 3, 'restore-point-ready': 10, delete: 3 },
  'eip-record-and-release': { 'save-config': 1, delete: 2 },
};

export function simulateSleepProgress(plan: Plan, now: Date): { resources: ResourceProgress[]; done: boolean } {
  const startedAt = plan.approvedAt ? Date.parse(plan.approvedAt) : now.getTime();
  const elapsed = Math.max(0, (now.getTime() - startedAt) / 1000);
  let done = true;

  const resources = plan.actions.flatMap((a): ResourceProgress[] => {
    const steps = stepsForAction(a.kind);
    if (steps.length === 0) return [];
    let t = 0;
    for (const step of steps) {
      const d = STEP_SECONDS[a.kind]?.[step] ?? 2;
      if (elapsed < t + d) {
        done = false;
        return [{ resourceId: a.resourceId, step, status: 'running', message: null, updatedAt: new Date(startedAt + t * 1000).toISOString() }];
      }
      t += d;
    }
    const last = steps[steps.length - 1]!;
    return [{ resourceId: a.resourceId, step: last, status: 'succeeded', message: null, updatedAt: new Date(startedAt + t * 1000).toISOString() }];
  });

  return { resources, done };
}

/**
 * Demo mode only: the audit entries the sleep workflow would have written for every step that
 * the simulation has finished so far (same shape and step names as the real workflow).
 */
export function simulatedStepAudits(plan: Plan, now: Date): AuditEntry[] {
  if (!plan.approvedAt) return [];
  const startedAt = Date.parse(plan.approvedAt);
  const elapsed = Math.max(0, (now.getTime() - startedAt) / 1000);
  const out: AuditEntry[] = [];
  for (const a of plan.actions) {
    let t = 0;
    for (const step of stepsForAction(a.kind)) {
      t += STEP_SECONDS[a.kind]?.[step] ?? 2;
      if (elapsed < t) break;
      out.push({
        projectId: plan.projectId,
        timestamp: new Date(startedAt + t * 1000).toISOString(),
        auditId: `sim-${a.resourceId}-${step}`,
        actor: 'workflow:sleep',
        action: step,
        resourceId: a.resourceId,
        result: 'success',
        before: null,
        after: null,
        details: 'Simulated in demo mode: nothing ran in AWS.',
      });
    }
  }
  return out;
}
