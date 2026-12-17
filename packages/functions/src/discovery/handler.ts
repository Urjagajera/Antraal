import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from 'aws-lambda';
import { REGION, type DiscoveryRequest, type DiscoverySource } from '@antraal/core';
import { BadRequestError, apiError, json, parseJsonBody } from '../lib/http';
import { accountIdFromArn } from './arn';
import { DiscoveryError, discover, type DiscoveryClients } from './discover';

/**
 * POST /discovery  (Cognito JWT required; wired by the CDK app)
 * Body: DiscoveryRequest. Returns DiscoveryResponse. Read-only.
 *
 * IAM needed: cloudformation:DescribeStacks, cloudformation:ListStackResources,
 * tag:GetResources, cloudtrail:LookupEvents, ec2:DescribeInstances,
 * ec2:DescribeVolumes, ec2:DescribeAddresses.
 */

const MAX_SOURCES = 10;

let clients: DiscoveryClients | undefined;
function getClients(): DiscoveryClients {
  if (!clients) {
    const region = process.env['AWS_REGION'] ?? REGION;
    clients = {
      cfn: new CloudFormationClient({ region }),
      tagging: new ResourceGroupsTaggingAPIClient({ region }),
      cloudtrail: new CloudTrailClient({ region }),
      ec2: new EC2Client({ region }),
    };
  }
  return clients;
}

export function parseDiscoveryRequest(body: unknown): DiscoveryRequest {
  if (!body || typeof body !== 'object') throw new BadRequestError('Body must be a JSON object.');
  const sources = (body as { sources?: unknown }).sources;
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new BadRequestError('"sources" must be a non-empty array.');
  }
  if (sources.length > MAX_SOURCES) throw new BadRequestError(`At most ${MAX_SOURCES} sources per request.`);

  const str = (v: unknown, name: string): string => {
    if (typeof v !== 'string' || v.trim() === '') throw new BadRequestError(`"${name}" must be a non-empty string.`);
    if (v.length > 512) throw new BadRequestError(`"${name}" is too long.`);
    return v.trim();
  };

  return {
    sources: sources.map((s, i): DiscoverySource => {
      const src = (s ?? {}) as Record<string, unknown>;
      switch (src['mode']) {
        case 'stack':
          return { mode: 'stack', stackName: str(src['stackName'], `sources[${i}].stackName`) };
        case 'tag':
          return {
            mode: 'tag',
            tagKey: str(src['tagKey'], `sources[${i}].tagKey`),
            tagValue: str(src['tagValue'], `sources[${i}].tagValue`),
          };
        case 'cloudtrail':
          return {
            mode: 'cloudtrail',
            startTime: str(src['startTime'], `sources[${i}].startTime`),
            endTime: str(src['endTime'], `sources[${i}].endTime`),
          };
        default:
          throw new BadRequestError(`sources[${i}].mode must be "stack", "tag" or "cloudtrail".`);
      }
    }),
  };
}

/** Testable entry point; `deps` lets tests inject mocked clients and a fixed clock. */
export async function handleDiscovery(
  event: APIGatewayProxyEventV2,
  context: Pick<Context, 'invokedFunctionArn'>,
  deps: { clients?: DiscoveryClients; now?: Date } = {},
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const request = parseDiscoveryRequest(parseJsonBody(event));
    const result = await discover(request.sources, deps.clients ?? getClients(), {
      region: process.env['AWS_REGION'] ?? REGION,
      accountId: accountIdFromArn(context.invokedFunctionArn),
      now: deps.now ?? new Date(),
    });
    return json(200, result);
  } catch (e) {
    if (e instanceof BadRequestError || e instanceof DiscoveryError) return apiError(400, 'bad-request', e.message);
    console.error('discovery failed', e);
    return apiError(500, 'internal', 'Discovery failed. Check the Lambda logs for details.');
  }
}

/** Lambda entry point (the runtime passes a callback as 3rd argument, so it is not forwarded). */
export const handler = (event: APIGatewayProxyEventV2, context: Context) => handleDiscovery(event, context);
