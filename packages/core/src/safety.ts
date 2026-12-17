import { isSystemResource } from './resources';
import { DESTRUCTIVE_ACTION_KINDS } from './types';
import type { ManifestRecord, Plan, PlanAction, PlanActionKind } from './types';

/**
 * Safety rules from CLAUDE.md §5, enforced in code.
 * The sleep workflow must call `assertDestructiveActionAllowed` right before every
 * terminate / delete / release call. Any failure throws a SafetyError: the caller
 * must abort that resource and mark the plan as partially failed.
 */

export type SafetyErrorCode =
  | 'plan-not-approved'
  | 'not-in-approved-plan'
  | 'wrong-action'
  | 'not-destructive'
  | 'system-resource'
  | 'restore-point-not-ready'
  | 'invalid-transition';

export class SafetyError extends Error {
  constructor(
    readonly code: SafetyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SafetyError';
  }
}

/** Plan states in which destructive steps may run. */
const RUNNABLE_STATES: ReadonlyArray<Plan['state']> = ['approved', 'executing'];

/** Rule 1 + 3: the plan must be approved and contain this resource with this action. */
export function assertInApprovedPlan(
  plan: Plan,
  projectId: string,
  resourceId: string,
  expectedKind: PlanActionKind,
): PlanAction {
  if (plan.projectId !== projectId) {
    throw new SafetyError(
      'not-in-approved-plan',
      `Plan ${plan.planId} belongs to project ${plan.projectId}, not ${projectId}.`,
    );
  }
  if (!RUNNABLE_STATES.includes(plan.state) || !plan.approvedAt) {
    throw new SafetyError('plan-not-approved', `Plan ${plan.planId} is ${plan.state}, not approved.`);
  }
  const action = plan.actions.find((a) => a.resourceId === resourceId);
  if (!action) {
    throw new SafetyError(
      'not-in-approved-plan',
      `${resourceId} is not in approved plan ${plan.planId}.`,
    );
  }
  if (action.kind !== expectedKind) {
    throw new SafetyError(
      'wrong-action',
      `Plan ${plan.planId} approves "${action.kind}" for ${resourceId}, not "${expectedKind}".`,
    );
  }
  return action;
}

/** Rule 4: never touch Antraal's own resources. Pass the resource's live tags from AWS. */
export function assertNotSystemResource(
  resourceId: string,
  liveTags: Parameters<typeof isSystemResource>[0],
): void {
  if (isSystemResource(liveTags)) {
    throw new SafetyError('system-resource', `${resourceId} is tagged antraal:system and must never be touched.`);
  }
}

/**
 * Rule 2: never delete before the restore point is confirmed available.
 * Elastic IPs have no restore point, but their manifest must have been saved first.
 */
export function assertRestorePointReady(
  kind: PlanActionKind,
  resourceId: string,
  manifest: ManifestRecord | null | undefined,
): void {
  if (!manifest || manifest.resourceId !== resourceId) {
    throw new SafetyError('restore-point-not-ready', `No saved manifest for ${resourceId}.`);
  }
  if (kind === 'eip-record-and-release') return;
  if (manifest.restorePointState !== 'available' || !manifest.restorePointId) {
    throw new SafetyError(
      'restore-point-not-ready',
      `Restore point for ${resourceId} is ${manifest.restorePointState}, not available.`,
    );
  }
}

export interface DestructiveCheck {
  plan: Plan;
  projectId: string;
  resourceId: string;
  kind: PlanActionKind;
  /** Tags read from AWS just now (not from our database). */
  liveTags: Parameters<typeof isSystemResource>[0];
  manifest: ManifestRecord | null | undefined;
}

/** All checks in one call. Run right before every destructive AWS call. */
export function assertDestructiveActionAllowed(check: DestructiveCheck): PlanAction {
  if (!DESTRUCTIVE_ACTION_KINDS.includes(check.kind)) {
    throw new SafetyError('not-destructive', `"${check.kind}" is not a destructive action.`);
  }
  assertNotSystemResource(check.resourceId, check.liveTags);
  const action = assertInApprovedPlan(check.plan, check.projectId, check.resourceId, check.kind);
  assertRestorePointReady(check.kind, check.resourceId, check.manifest);
  return action;
}

/** Rule 1: dry run until a person approves this exact plan. Returns a new plan object. */
export function approvePlan(plan: Plan, approvedBy: string, now: string): Plan {
  if (plan.state !== 'draft') {
    throw new SafetyError('invalid-transition', `Only a draft plan can be approved; plan is ${plan.state}.`);
  }
  if (!approvedBy) {
    throw new SafetyError('invalid-transition', 'approvedBy is required.');
  }
  if (!plan.actions.some((a) => DESTRUCTIVE_ACTION_KINDS.includes(a.kind))) {
    throw new SafetyError('invalid-transition', 'Plan has nothing to put to sleep.');
  }
  return { ...plan, state: 'approved', approvedBy, approvedAt: now };
}
