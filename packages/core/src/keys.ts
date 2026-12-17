import type { ResourceType } from './types';

/**
 * DynamoDB single-table keys (CLAUDE.md §7).
 *
 *   Project   PK=PROJECT#<id>  SK=META
 *   Resource  PK=PROJECT#<id>  SK=RES#<type>#<resourceId>
 *   Plan      PK=PROJECT#<id>  SK=PLAN#<planId>
 *   Manifest  PK=PROJECT#<id>  SK=MANIFEST#<resourceId>
 *   Audit     PK=PROJECT#<id>  SK=AUDIT#<isoTimestamp>#<uuid>
 *   Wake lock PK=PROJECT#<id>  SK=LOCK#WAKE
 */

export const SK_META = 'META';
export const SK_WAKE_LOCK = 'LOCK#WAKE';

export const SK_PREFIX = {
  resource: 'RES#',
  plan: 'PLAN#',
  manifest: 'MANIFEST#',
  audit: 'AUDIT#',
} as const;

const PK_PREFIX = 'PROJECT#';

/** IDs must not contain '#', or keys could not be parsed back. */
function assertKeyPart(name: string, value: string): void {
  if (value.length === 0) {
    throw new Error(`${name} must not be empty`);
  }
  if (value.includes('#')) {
    throw new Error(`${name} must not contain '#': ${value}`);
  }
}

export function projectPk(projectId: string): string {
  assertKeyPart('projectId', projectId);
  return `${PK_PREFIX}${projectId}`;
}

export function projectIdFromPk(pk: string): string {
  if (!pk.startsWith(PK_PREFIX)) {
    throw new Error(`Not a project key: ${pk}`);
  }
  const id = pk.slice(PK_PREFIX.length);
  assertKeyPart('projectId', id);
  return id;
}

export function resourceSk(type: ResourceType, resourceId: string): string {
  assertKeyPart('resourceId', resourceId);
  return `${SK_PREFIX.resource}${type}#${resourceId}`;
}

export function planSk(planId: string): string {
  assertKeyPart('planId', planId);
  return `${SK_PREFIX.plan}${planId}`;
}

export function manifestSk(resourceId: string): string {
  assertKeyPart('resourceId', resourceId);
  return `${SK_PREFIX.manifest}${resourceId}`;
}

/** Audit keys sort by time, so a Query with ScanIndexForward=false gives newest first. */
export function auditSk(isoTimestamp: string, auditId: string): string {
  if (Number.isNaN(Date.parse(isoTimestamp))) {
    throw new Error(`Not an ISO timestamp: ${isoTimestamp}`);
  }
  assertKeyPart('auditId', auditId);
  return `${SK_PREFIX.audit}${isoTimestamp}#${auditId}`;
}

export type ParsedSk =
  | { entity: 'project' }
  | { entity: 'wake-lock' }
  | { entity: 'resource'; resourceType: ResourceType; resourceId: string }
  | { entity: 'plan'; planId: string }
  | { entity: 'manifest'; resourceId: string }
  | { entity: 'audit'; timestamp: string; auditId: string };

/** Turns a sort key back into what it points to. Throws on unknown keys. */
export function parseSk(sk: string): ParsedSk {
  if (sk === SK_META) return { entity: 'project' };
  if (sk === SK_WAKE_LOCK) return { entity: 'wake-lock' };

  const parts = sk.split('#');
  if (sk.startsWith(SK_PREFIX.resource) && parts.length === 3 && parts[1] && parts[2]) {
    return { entity: 'resource', resourceType: parts[1] as ResourceType, resourceId: parts[2] };
  }
  if (sk.startsWith(SK_PREFIX.plan) && parts.length === 2 && parts[1]) {
    return { entity: 'plan', planId: parts[1] };
  }
  if (sk.startsWith(SK_PREFIX.manifest) && parts.length === 2 && parts[1]) {
    return { entity: 'manifest', resourceId: parts[1] };
  }
  if (sk.startsWith(SK_PREFIX.audit) && parts.length === 3 && parts[1] && parts[2]) {
    return { entity: 'audit', timestamp: parts[1], auditId: parts[2] };
  }
  throw new Error(`Unknown sort key: ${sk}`);
}
