import {
  categoryOf,
  estimateMonthlyCost,
  isSystemResource,
  type CreateProjectRequest,
  type Resource,
  type ResourceType,
} from '@antraal/core';
import { BadRequestError } from '../lib/http';

const RESOURCE_TYPES: ResourceType[] = [
  'ec2-instance',
  'ebs-volume',
  'elastic-ip',
  'rds-instance',
  'nat-gateway',
  'load-balancer',
  'lambda-function',
  'api-gateway',
  's3-bucket',
  'dynamodb-table',
  'unsupported',
];
const DETAIL_KIND: Partial<Record<ResourceType, string>> = {
  'ec2-instance': 'ec2-instance',
  'ebs-volume': 'ebs-volume',
  'elastic-ip': 'elastic-ip',
  'rds-instance': 'rds-instance',
};
const MAX_RESOURCES = 200;

function str(v: unknown, name: string, max = 200): string {
  if (typeof v !== 'string' || v.trim() === '') throw new BadRequestError(`"${name}" must be a non-empty string.`);
  if (v.length > max) throw new BadRequestError(`"${name}" is too long.`);
  return v.trim();
}

function port(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 65535) throw new BadRequestError(`"${name}" must be a port (1-65535).`);
  return v;
}

function path(v: unknown, name: string): string {
  const s = str(v, name, 512);
  if (!s.startsWith('/')) throw new BadRequestError(`"${name}" must start with "/".`);
  if (/[\s<>"]/.test(s)) throw new BadRequestError(`"${name}" contains characters that are not allowed.`);
  return s;
}

/**
 * Validates POST /projects. Category, supported flag and cost are recomputed here, never
 * trusted from the browser. Antraal's own resources are refused (safety rule 4).
 */
export function parseCreateProject(body: unknown): CreateProjectRequest {
  if (!body || typeof body !== 'object') throw new BadRequestError('Body must be a JSON object.');
  const b = body as Record<string, unknown>;
  const scheme = b['appScheme'];
  if (scheme !== 'http' && scheme !== 'https') throw new BadRequestError('"appScheme" must be "http" or "https".');
  if (!Array.isArray(b['resources']) || b['resources'].length === 0) throw new BadRequestError('"resources" must be a non-empty array.');
  if (b['resources'].length > MAX_RESOURCES) throw new BadRequestError(`At most ${MAX_RESOURCES} resources per project.`);

  const seen = new Set<string>();
  const resources = (b['resources'] as unknown[]).map((raw, i): Omit<Resource, 'projectId'> => {
    if (!raw || typeof raw !== 'object') throw new BadRequestError(`resources[${i}] must be an object.`);
    const r = raw as Record<string, unknown>;
    const type = r['type'] as ResourceType;
    if (!RESOURCE_TYPES.includes(type)) throw new BadRequestError(`resources[${i}].type is not known.`);
    const resourceId = str(r['resourceId'], `resources[${i}].resourceId`, 512);
    if (resourceId.includes('#')) throw new BadRequestError(`resources[${i}].resourceId must not contain "#".`);
    const key = `${type}|${resourceId}`;
    if (seen.has(key)) throw new BadRequestError(`resources[${i}] is listed twice.`);
    seen.add(key);

    const tags = (r['tags'] ?? {}) as Record<string, unknown>;
    if (typeof tags !== 'object' || Array.isArray(tags) || Object.values(tags).some((v) => typeof v !== 'string')) {
      throw new BadRequestError(`resources[${i}].tags must map strings to strings.`);
    }
    if (isSystemResource(tags as Record<string, string>)) {
      throw new BadRequestError(`resources[${i}] (${resourceId}) belongs to Antraal itself and cannot be added.`);
    }

    const details = r['details'] as Resource['details'] | undefined;
    if (!details || typeof details !== 'object' || typeof (details as { kind?: unknown }).kind !== 'string') {
      throw new BadRequestError(`resources[${i}].details is missing.`);
    }
    const expectedKind = DETAIL_KIND[type] ?? 'generic';
    if (details.kind !== expectedKind) throw new BadRequestError(`resources[${i}].details does not match its type.`);

    const via = r['discoveredVia'];
    const category = categoryOf(type);
    const partial = { type, details };
    return {
      type,
      resourceId,
      arn: typeof r['arn'] === 'string' ? r['arn'] : null,
      awsType: typeof r['awsType'] === 'string' ? r['awsType'].slice(0, 200) : type,
      name: typeof r['name'] === 'string' ? r['name'].slice(0, 200) : null,
      region: typeof r['region'] === 'string' ? r['region'] : 'ap-south-1',
      discoveredVia: via === 'stack' || via === 'tag' || via === 'cloudtrail' ? via : 'manual',
      category,
      supported: category === 'supported',
      estMonthlyCost: estimateMonthlyCost(partial),
      tags: tags as Record<string, string>,
      details,
    };
  });

  return {
    name: str(b['name'], 'name', 100),
    appScheme: scheme,
    appPort: port(b['appPort'], 'appPort'),
    appPath: path(b['appPath'], 'appPath'),
    healthCheckPort: port(b['healthCheckPort'], 'healthCheckPort'),
    healthCheckPath: path(b['healthCheckPath'], 'healthCheckPath'),
    resources,
  };
}
