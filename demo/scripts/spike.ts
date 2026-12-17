/**
 * Go/no-go spike (CLAUDE.md §13, Dec 18 1 PM): can we put the demo EC2 app to sleep and bring
 * it back with the same data in under 5 minutes?
 *
 *   AMI (with reboot) -> terminate -> RunInstances from the AMI with the same config
 *   -> wait running -> HTTP health check on the NEW public DNS -> compare data
 *
 * It uses the real @antraal/core manifest code (buildEc2Manifest, buildRunInstancesInput), so it
 * also checks that code against real AWS responses.
 *
 * DESTRUCTIVE: it terminates the demo instance. It refuses anything not tagged
 * project=antraal-demo and asks you to type the instance ID first (unless --yes).
 * The Elastic IP is left alone (Antraal would release it; here CloudFormation still owns it).
 *
 * Run from the repo root:  npx tsx demo/scripts/spike.ts [--stack AntraalDemo] [--yes]
 * Runbook: docs/spike.md
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  CreateImageCommand,
  DescribeAddressesCommand,
  DescribeImagesCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  ModifyInstanceAttributeCommand,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type Instance,
  type RunInstancesCommandInput,
} from '@aws-sdk/client-ec2';
import {
  REGION,
  buildEc2Manifest,
  buildRunInstancesInput,
  isSystemResource,
  tagsToMap,
  volumesToDeleteWithInstance,
  type Ec2Manifest,
} from '@antraal/core';
import { DEMO_APP_PORT, DEMO_HEALTH_CHECK_PATH, DEMO_STACK_NAME, DEMO_TAG_KEY, DEMO_TAG_VALUE } from '../lib/constants';

/** The go/no-go bar from CLAUDE.md §13. */
export const GO_WAKE_SECONDS = 5 * 60;

export class SpikeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpikeError';
  }
}

export interface SpikeOptions {
  stackName: string;
  /** Only used inside the manifest and tags. */
  projectId: string;
  skipConfirm: boolean;
  imageTimeoutSeconds: number;
  healthTimeoutSeconds: number;
}

export interface SpikeDeps {
  cfn: Pick<CloudFormationClient, 'send'>;
  ec2: Pick<EC2Client, 'send'>;
  fetch: typeof fetch;
  /** Returns true only if the person typed `expected`. */
  confirm: (question: string, expected: string) => Promise<boolean>;
  log: (line: string) => void;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pollMs: number;
}

export interface AppSnapshot {
  healthy: boolean;
  notes: string[];
  servedBy: string | null;
  installedOn: string | null;
}

export interface SpikeReport {
  stackName: string;
  oldInstanceId: string;
  newInstanceId: string | null;
  amiId: string;
  snapshotIds: string[];
  oldAppUrl: string;
  newAppUrl: string | null;
  before: AppSnapshot;
  after: AppSnapshot | null;
  timings: Array<{ step: string; at: string; secondsSinceStart: number }>;
  /** RunInstances -> health check passes: what a visitor on the wake link waits for. */
  wakeSeconds: number | null;
  /** Start -> AMI available: what the sleep workflow waits for before it may terminate. */
  imageSeconds: number;
  sameNotes: boolean;
  diskRestored: boolean;
  go: boolean;
  verdict: string;
  manifest: Ec2Manifest;
}

const decode = (s: string) =>
  s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');

/** Reads the guestbook page and health check. Never throws: an unreachable app is just "not healthy". */
export async function readApp(doFetch: typeof fetch, baseUrl: string): Promise<AppSnapshot> {
  const empty: AppSnapshot = { healthy: false, notes: [], servedBy: null, installedOn: null };
  try {
    const health = await doFetch(new URL(DEMO_HEALTH_CHECK_PATH, baseUrl), { signal: AbortSignal.timeout(3000) });
    if (!health.ok) return empty;
    const html = await (await doFetch(new URL('/', baseUrl), { signal: AbortSignal.timeout(5000) })).text();
    return {
      healthy: true,
      notes: [...html.matchAll(/<li><p>([\s\S]*?)<\/p>/g)].map((m) => decode(m[1]!)),
      servedBy: html.match(/Served by <b>(.*?)<\/b>/)?.[1] ?? null,
      installedOn: html.match(/App installed on <b>(.*?)<\/b>/)?.[1] ?? null,
    };
  } catch {
    return empty;
  }
}

async function describeInstance(ec2: SpikeDeps['ec2'], instanceId: string): Promise<Instance> {
  const res = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
  const instance = res.Reservations?.[0]?.Instances?.[0];
  if (!instance) throw new SpikeError(`Instance ${instanceId} not found.`);
  return instance;
}

/** Polls `check` until it returns a value, or gives up after `timeoutSeconds` (returns null). */
async function pollUntil<T>(
  deps: SpikeDeps,
  timeoutSeconds: number,
  check: () => Promise<T | null>,
): Promise<T | null> {
  const deadline = deps.now().getTime() + timeoutSeconds * 1000;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (deps.now().getTime() >= deadline) return null;
    await deps.sleep(deps.pollMs);
  }
}

export async function runSpike(opts: SpikeOptions, deps: SpikeDeps): Promise<SpikeReport> {
  const start = deps.now();
  const timings: SpikeReport['timings'] = [];
  const mark = (step: string) => {
    const at = deps.now();
    const secondsSinceStart = Math.round((at.getTime() - start.getTime()) / 1000);
    timings.push({ step, at: at.toISOString(), secondsSinceStart });
    deps.log(`[${String(secondsSinceStart).padStart(4)}s] ${step}`);
    return at;
  };

  // 1. Find the demo instance from the stack outputs.
  const stack = (await deps.cfn.send(new DescribeStacksCommand({ StackName: opts.stackName }))).Stacks?.[0];
  const outputs = Object.fromEntries((stack?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
  const oldInstanceId = outputs['InstanceId'];
  const oldAppUrl = outputs['AppUrl'];
  if (!oldInstanceId || !oldAppUrl) {
    throw new SpikeError(`Stack ${opts.stackName} has no InstanceId/AppUrl outputs. Deploy demo/ first.`);
  }

  // 2. Safety: only ever touch the demo instance (CLAUDE.md §5.8).
  const instance = await describeInstance(deps.ec2, oldInstanceId);
  const tags = tagsToMap(instance.Tags);
  if (isSystemResource(instance.Tags)) throw new SpikeError(`${oldInstanceId} is an Antraal system resource. Refusing.`);
  if (tags[DEMO_TAG_KEY] !== DEMO_TAG_VALUE) {
    throw new SpikeError(`${oldInstanceId} is not tagged ${DEMO_TAG_KEY}=${DEMO_TAG_VALUE}. Refusing to touch it.`);
  }
  if (instance.State?.Name !== 'running') {
    throw new SpikeError(`${oldInstanceId} is ${instance.State?.Name ?? 'in an unknown state'}, expected running.`);
  }

  // 3. What the app serves before the sleep.
  const before = await readApp(deps.fetch, oldAppUrl);
  if (!before.healthy) throw new SpikeError(`The app at ${oldAppUrl} is not answering ${DEMO_HEALTH_CHECK_PATH}. Fix that first.`);
  deps.log(`Before: ${before.notes.length} notes, served by ${before.servedBy}, installed on ${before.installedOn}`);

  // 4. Capture everything needed to relaunch (CLAUDE.md §8).
  const volumeIds = (instance.BlockDeviceMappings ?? []).map((m) => m.Ebs?.VolumeId).filter((v): v is string => !!v);
  const volumes = volumeIds.length
    ? ((await deps.ec2.send(new DescribeVolumesCommand({ VolumeIds: volumeIds }))).Volumes ?? [])
    : [];
  const userData = await deps.ec2.send(new DescribeInstanceAttributeCommand({ InstanceId: oldInstanceId, Attribute: 'userData' }));
  const addresses = await deps.ec2.send(
    new DescribeAddressesCommand({ Filters: [{ Name: 'instance-id', Values: [oldInstanceId] }] }),
  );

  // 5. Last chance to stop.
  if (
    !opts.skipConfirm &&
    !(await deps.confirm(`This creates an AMI of ${oldInstanceId} and then TERMINATES it. Type the instance ID to go on: `, oldInstanceId))
  ) {
    throw new SpikeError('Stopped: nothing was changed.');
  }
  mark('start');

  // 6. Restore point: AMI with reboot (decision D7). Tag the AMI and its snapshots for cleanup.
  const spikeTags = [
    { Key: DEMO_TAG_KEY, Value: DEMO_TAG_VALUE },
    { Key: 'antraal:spike', Value: 'true' },
  ];
  const image = await deps.ec2.send(
    new CreateImageCommand({
      InstanceId: oldInstanceId,
      Name: `antraal-spike-${oldInstanceId}-${Math.floor(start.getTime() / 1000)}`,
      Description: `Antraal go/no-go spike restore point for ${oldInstanceId}`,
      NoReboot: false,
      TagSpecifications: [
        { ResourceType: 'image', Tags: spikeTags },
        { ResourceType: 'snapshot', Tags: spikeTags },
      ],
    }),
  );
  if (!image.ImageId) throw new SpikeError('CreateImage returned no image ID. Nothing was terminated.');
  const amiId = image.ImageId;
  deps.log(`Creating ${amiId}...`);

  // Builds the manifest before anything is deleted; throws ManifestError if something is missing.
  let manifest: Ec2Manifest;
  try {
    manifest = buildEc2Manifest({
      projectId: opts.projectId,
      instance,
      volumes,
      userDataBase64: userData.UserData?.Value,
      elasticIp: addresses.Addresses?.[0],
      amiId,
      now: deps.now().toISOString(),
    });
  } catch (e) {
    throw new SpikeError(`${(e as Error).message} Nothing was terminated. Deregister ${amiId} when you are done.`);
  }

  // 7. Safety rule 2: never terminate before the restore point is available.
  let snapshotIds: string[] = [];
  const imageReady = await pollUntil(deps, opts.imageTimeoutSeconds, async () => {
    const img = (await deps.ec2.send(new DescribeImagesCommand({ ImageIds: [amiId] }))).Images?.[0];
    if (img?.State === 'available') {
      snapshotIds = (img.BlockDeviceMappings ?? []).map((b) => b.Ebs?.SnapshotId).filter((s): s is string => !!s);
      return true;
    }
    if (img?.State && ['failed', 'invalid', 'error', 'deregistered'].includes(img.State)) {
      throw new SpikeError(`${amiId} ended in state ${img.State}. Nothing was terminated.`);
    }
    return null;
  });
  if (!imageReady) throw new SpikeError(`${amiId} was not available after ${opts.imageTimeoutSeconds}s. Nothing was terminated.`);
  const imageAt = mark(`AMI ${amiId} available`);

  // 8. Volumes kept on termination are in the AMI; delete them with the instance, or they keep costing.
  for (const b of volumesToDeleteWithInstance(manifest)) {
    await deps.ec2.send(
      new ModifyInstanceAttributeCommand({
        InstanceId: oldInstanceId,
        BlockDeviceMappings: [{ DeviceName: b.deviceName, Ebs: { DeleteOnTermination: true } }],
      }),
    );
  }

  // 9. Sleep.
  await deps.ec2.send(new TerminateInstancesCommand({ InstanceIds: [oldInstanceId] }));
  mark(`terminated ${oldInstanceId}`);

  // 10. Wake: relaunch with exactly what Antraal's wake workflow will send.
  // core types InstanceType as a plain string; the SDK wants its own union type.
  const run = await deps.ec2.send(new RunInstancesCommand(buildRunInstancesInput(manifest) as RunInstancesCommandInput));
  const newInstanceId = run.Instances?.[0]?.InstanceId ?? null;
  if (!newInstanceId) throw new SpikeError('RunInstances returned no instance ID.');
  const launchedAt = mark(`launched ${newInstanceId}`);

  const report = (fields: Partial<SpikeReport>): SpikeReport => ({
    stackName: opts.stackName,
    oldInstanceId,
    newInstanceId,
    amiId,
    snapshotIds,
    oldAppUrl,
    newAppUrl: null,
    before,
    after: null,
    timings,
    wakeSeconds: null,
    imageSeconds: Math.round((imageAt.getTime() - start.getTime()) / 1000),
    sameNotes: false,
    diskRestored: false,
    go: false,
    verdict: '',
    manifest,
    ...fields,
  });

  // 11. Running with a public address (it is new: the Elastic IP is not re-used, decision D5).
  const host = await pollUntil(deps, opts.healthTimeoutSeconds, async () => {
    const i = await describeInstance(deps.ec2, newInstanceId);
    return i.State?.Name === 'running' ? i.PublicDnsName || i.PublicIpAddress || null : null;
  });
  if (!host) return report({ verdict: 'NO-GO: the new instance never reached running with a public address.' });
  mark(`running at ${host}`);
  const newAppUrl = `http://${host}:${DEMO_APP_PORT}/`;

  // 12. Health check on the new address.
  const healthy = await pollUntil(deps, opts.healthTimeoutSeconds, async () =>
    (await readApp(deps.fetch, newAppUrl)).healthy ? true : null,
  );
  if (!healthy) {
    return report({ newAppUrl, verdict: `NO-GO: ${newAppUrl} did not pass the health check in ${opts.healthTimeoutSeconds}s.` });
  }
  const healthyAt = mark('health check passed');

  // 13. Same data? Notes come from DynamoDB; the install record comes from the restored disk.
  const after = await readApp(deps.fetch, newAppUrl);
  const wakeSeconds = Math.round((healthyAt.getTime() - launchedAt.getTime()) / 1000);
  const sameNotes = JSON.stringify(after.notes) === JSON.stringify(before.notes);
  const diskRestored = after.installedOn !== null && after.installedOn === before.installedOn;
  const go = sameNotes && diskRestored && wakeSeconds < GO_WAKE_SECONDS;
  const verdict = go
    ? `GO: woke in ${wakeSeconds}s with the same ${after.notes.length} notes and the same disk.`
    : `NO-GO: wake ${wakeSeconds}s (limit ${GO_WAKE_SECONDS}s), same notes: ${sameNotes}, disk restored: ${diskRestored}.`;
  return report({ newAppUrl, after, wakeSeconds, sameNotes, diskRestored, go, verdict });
}

function cleanupCommands(r: SpikeReport): string[] {
  return [
    `# When you no longer need the relaunched instance:`,
    ...(r.newInstanceId ? [`aws ec2 terminate-instances --region ${REGION} --instance-ids ${r.newInstanceId}`] : []),
    `# Restore point (costs per GB-month until removed):`,
    `aws ec2 deregister-image --region ${REGION} --image-id ${r.amiId}`,
    ...r.snapshotIds.map((s) => `aws ec2 delete-snapshot --region ${REGION} --snapshot-id ${s}`),
  ];
}

function parseArgs(argv: string[]): SpikeOptions {
  const opts: SpikeOptions = {
    stackName: DEMO_STACK_NAME,
    projectId: 'antraal-demo',
    skipConfirm: false,
    imageTimeoutSeconds: 15 * 60,
    healthTimeoutSeconds: 10 * 60,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--yes') opts.skipConfirm = true;
    else if (arg === '--stack' && argv[i + 1]) opts.stackName = argv[++i]!;
    else throw new SpikeError(`Unknown argument: ${arg}. Usage: spike.ts [--stack AntraalDemo] [--yes]`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const deps: SpikeDeps = {
    cfn: new CloudFormationClient({ region: REGION }),
    ec2: new EC2Client({ region: REGION }),
    fetch,
    confirm: async (question, expected) => (await rl.question(question)).trim() === expected,
    log: (line) => console.log(line),
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollMs: 5000,
  };
  try {
    const report = await runSpike(opts, deps);
    const dir = fileURLToPath(new URL('./out/', import.meta.url));
    mkdirSync(dir, { recursive: true });
    const file = `${dir}spike-${report.timings[0]?.at.replaceAll(':', '-') ?? Date.now()}.json`;
    writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(`\n${report.verdict}`);
    console.log(`AMI ready after ${report.imageSeconds}s. New app: ${report.newAppUrl ?? '-'}`);
    console.log(`Report: ${file}\n`);
    console.log(cleanupCommands(report).join('\n'));
    process.exitCode = report.go ? 0 : 2;
  } finally {
    rl.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e instanceof SpikeError ? e.message : e);
    process.exitCode = 1;
  });
}
