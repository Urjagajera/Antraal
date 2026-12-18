import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { PROJECT_TAG_KEY, isSystemResource, type Resource, type ResourceType } from '@antraal/core';
import { resolveCandidates, type Candidate, type DiscoverOptions, type DiscoveryClients } from './discover';

const EC2_TYPES: ReadonlySet<ResourceType> = new Set(['ec2-instance', 'ebs-volume', 'elastic-ip']);

/**
 * The project's resources as they are in AWS right now. A wake launches an instance with a new
 * ID, so plans must never be built from the list saved when the project was created.
 *
 * - Saved instances, volumes and Elastic IPs are described again; gone ones are dropped.
 * - Instances Antraal relaunched are found by their antraal:project tag.
 * - Volumes attached to these instances are always included (they are deleted with them).
 * - Elastic IPs the owner left out of the project stay out.
 * - Other resource types are kept as saved: Antraal never changes them.
 *
 * Read-only. Throws if AWS cannot be read: better no plan than a plan from old data.
 */
export async function refreshResources(
  projectId: string,
  saved: Resource[],
  clients: Pick<DiscoveryClients, 'ec2' | 'tagging'>,
  opts: Pick<DiscoverOptions, 'region' | 'accountId'>,
): Promise<Resource[]> {
  const candidates = new Map<string, Candidate>();
  const add = (c: Candidate) => {
    const key = `${c.awsType}|${c.id}`;
    if (!candidates.has(key)) candidates.set(key, c);
  };
  for (const r of saved) {
    if (EC2_TYPES.has(r.type)) add({ awsType: r.awsType, id: r.resourceId, arn: r.arn, via: r.discoveredVia, tags: null });
  }

  let token: string | undefined;
  do {
    const res = await clients.ec2.send(
      new DescribeInstancesCommand({ Filters: [{ Name: `tag:${PROJECT_TAG_KEY}`, Values: [projectId] }], NextToken: token }),
    );
    for (const i of (res.Reservations ?? []).flatMap((r) => r.Instances ?? [])) {
      const state = i.State?.Name;
      if (i.InstanceId && state !== 'terminated' && state !== 'shutting-down') {
        add({ awsType: 'AWS::EC2::Instance', id: i.InstanceId, arn: null, via: 'tag', tags: null });
      }
    }
    token = res.NextToken;
  } while (token);

  const { resources } = await resolveCandidates(candidates, clients, opts);
  const savedIps = new Set(saved.filter((r) => r.type === 'elastic-ip').map((r) => r.resourceId));
  const live = resources
    .filter((r) => !isSystemResource(r.tags))
    .filter((r) => r.type !== 'elastic-ip' || savedIps.has(r.resourceId))
    .map((r): Resource => ({ ...r, projectId }));
  return [...live, ...saved.filter((r) => !EC2_TYPES.has(r.type))];
}
