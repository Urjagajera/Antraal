import { DescribeInstancesCommand, EC2Client, RunInstancesCommand, TerminateInstancesCommand, type Instance } from '@aws-sdk/client-ec2';
import { WAKE_WORKFLOW_ACTOR, buildWakeLock, nowEpochSeconds } from '@antraal/core';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import type { MemoryManifestFiles } from '../sleep/store';
import { AMI, NEW, NEW_DNS, OLD, P, PLAN, plan, project, sleptProject } from './fixtures';
import { handleWakeStep } from './handler';
import type { ProbeResult } from './probe';
import {
  WOKEN_FROM_TAG_KEY,
  clientToken,
  failSafe,
  finish,
  healthCheck,
  healthUrl,
  instanceCheck,
  launch,
  load,
  recordFailure,
  type InstanceResult,
  type WakeDeps,
} from './steps';
import type { MemoryWakeStore } from './store';

const ec2 = mockClient(EC2Client);
const T0 = new Date('2026-12-19T05:00:00.000Z');

let store: MemoryWakeStore;
let files: MemoryManifestFiles;
let lockAcquiredAt: string;
let clock: number;
let probes: string[];
let answers: ProbeResult[];
let deps: WakeDeps;

const ref = () => ({ projectId: P, lockAcquiredAt });
const deadline = () => new Date(T0.getTime() + 18 * 60_000).toISOString();
const item = (retryCount = 0) => ({ ...ref(), resourceId: OLD, deadline: deadline(), retryCount });
const audits = (action?: string) => store.audits.filter((a) => !action || a.action === action);
const ran = (instanceId: string | null = NEW, host: string | null = NEW_DNS): InstanceResult => ({
  resourceId: OLD,
  instanceId,
  host,
  ok: true,
  ready: true,
  error: null,
});
const relaunched = (overrides: Partial<Instance> = {}): Instance => ({
  InstanceId: NEW,
  State: { Name: 'running' },
  PublicDnsName: NEW_DNS,
  Tags: [
    { Key: 'antraal:project', Value: P },
    { Key: 'antraal:managed', Value: 'true' },
    { Key: WOKEN_FROM_TAG_KEY, Value: OLD },
  ],
  ...overrides,
});

beforeEach(async () => {
  ec2.reset();
  ({ store, files, lockAcquiredAt } = await sleptProject(T0));
  clock = T0.getTime() + 1000;
  probes = [];
  answers = [];
  let id = 0;
  deps = {
    ec2: new EC2Client({ region: 'ap-south-1' }),
    store,
    files,
    probe: async (url) => {
      probes.push(url);
      return answers.shift() ?? { healthy: false, detail: 'connect ECONNREFUSED' };
    },
    now: () => new Date(clock),
    newId: () => `a${++id}`,
  };
  ec2.on(DescribeInstancesCommand).resolves({ Reservations: [] });
  ec2.on(RunInstancesCommand).resolves({ Instances: [{ InstanceId: NEW }] });
  ec2.on(TerminateInstancesCommand).resolves({});
});

describe('load', () => {
  it('lists the instances to wake and sets a deadline 2 minutes before the lock runs out', async () => {
    const res = await load(ref(), deps);
    expect(res).toMatchObject({ ok: true, planId: PLAN, deadline: deadline() });
    expect(res.instances).toEqual([{ projectId: P, lockAcquiredAt, resourceId: OLD, deadline: deadline() }]);
    expect(audits('PrepareWake')[0]).toMatchObject({ actor: WAKE_WORKFLOW_ACTOR, result: 'success' });
    expect(ec2.calls()).toHaveLength(0);
  });

  it.each([
    ['the project is not waking', () => store.projects.set(P, project({ status: 'sleeping' })), /sleeping, not waking/],
    ['another wake took the lock', () => store.locks.set(P, buildWakeLock(P, nowEpochSeconds(T0) + 5)), /Another wake/],
    ['the last sleep failed', () => store.plans.set(PLAN, plan({ state: 'failed' })), /plan is failed/],
    ['an AMI is not ready', () => (store.manifests.get(`${P}/${OLD}`)!.restorePointState = 'pending'), /No ready restore point for i-0old/],
  ])('starts nothing when %s', async (_, arrange, message) => {
    arrange();
    const res = await load(ref(), deps);
    expect(res).toMatchObject({ ok: false, instances: [] });
    expect(res.error).toMatch(message);
  });
});

describe('launch', () => {
  it('relaunches from the AMI with the saved configuration, tagged so a retry finds it', async () => {
    const res = await launch(item(), deps);
    expect(res).toEqual({ resourceId: OLD, instanceId: NEW, host: null, ok: true, ready: false, error: null });

    const input = ec2.commandCalls(RunInstancesCommand)[0]!.args[0].input;
    expect(input).toMatchObject({
      ImageId: AMI,
      InstanceType: 't3.micro',
      UserData: 'IyEvYmluL2Jhc2g=',
      IamInstanceProfile: { Arn: 'arn:aws:iam::123456789012:instance-profile/guestbook' },
      NetworkInterfaces: [{ DeviceIndex: 0, SubnetId: 'subnet-1', Groups: ['sg-1'], AssociatePublicIpAddress: true }],
      ClientToken: clientToken(item()),
    });
    const tags = input.TagSpecifications!.find((t) => t.ResourceType === 'instance')!.Tags!;
    expect(tags).toEqual(
      expect.arrayContaining([
        { Key: 'antraal:project', Value: P },
        { Key: 'antraal:managed', Value: 'true' },
        { Key: 'project', Value: 'antraal-demo' },
      ]),
    );
    // The woken-from tag from an earlier wake is replaced, never duplicated.
    expect(tags.filter((t) => t.Key === WOKEN_FROM_TAG_KEY)).toEqual([{ Key: WOKEN_FROM_TAG_KEY, Value: OLD }]);
    expect(audits('RunInstances')[0]).toMatchObject({ resourceId: OLD, result: 'success', after: { instanceId: NEW, amiId: AMI } });
  });

  it('uses the same client token on every retry of one wake, and a new one for the next wake', () => {
    expect(clientToken(item(0))).toBe(clientToken(item(2)));
    expect(clientToken({ ...item(), lockAcquiredAt: '2026-12-19T06:00:00.000Z' })).not.toBe(clientToken(item()));
    expect(clientToken(item())).toHaveLength(64);
  });

  it('reuses the copy an earlier attempt started instead of launching a second one', async () => {
    ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [relaunched({ State: { Name: 'pending' } })] }] });
    const res = await launch(item(), deps);
    expect(res.instanceId).toBe(NEW);
    expect(ec2.commandCalls(RunInstancesCommand)).toHaveLength(0);
    const filters = ec2.commandCalls(DescribeInstancesCommand)[0]!.args[0].input.Filters;
    expect(filters).toEqual([
      { Name: 'tag:antraal:project', Values: [P] },
      { Name: `tag:${WOKEN_FROM_TAG_KEY}`, Values: [OLD] },
      { Name: 'instance-state-name', Values: ['pending', 'running'] },
    ]);
    expect(audits('ReuseInstance')).toHaveLength(1);
  });

  it('starts nothing once another wake has taken the lock (safety rule 7)', async () => {
    store.locks.set(P, buildWakeLock(P, nowEpochSeconds(T0) + 5));
    const res = await launch(item(), deps);
    expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/Another wake/) });
    expect(ec2.commandCalls(RunInstancesCommand)).toHaveLength(0);
  });

  it('lets Step Functions retry throttling, then records a failure on the last attempt', async () => {
    ec2.on(RunInstancesCommand).rejects(Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded' }));
    await expect(launch(item(0), deps)).rejects.toThrow('Rate exceeded');
    expect(await launch(item(2), deps)).toMatchObject({ ok: false, instanceId: null, error: 'RequestLimitExceeded: Rate exceeded' });
    expect(audits('RunInstances').at(-1)!.result).toBe('failure');
  });
});

describe('instanceCheck', () => {
  const check = () => ({ ...item(), instanceId: NEW });

  it('waits while pending, then reports the new public host', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [NEW] }).resolves({ Reservations: [{ Instances: [relaunched({ State: { Name: 'pending' } })] }] });
    expect(await instanceCheck(check(), deps)).toMatchObject({ ok: true, ready: false, instanceId: NEW });

    ec2.on(DescribeInstancesCommand, { InstanceIds: [NEW] }).resolves({ Reservations: [{ Instances: [relaunched()] }] });
    expect(await instanceCheck(check(), deps)).toEqual({ resourceId: OLD, instanceId: NEW, host: NEW_DNS, ok: true, ready: true, error: null });
  });

  it('falls back to the public IP when the VPC has no DNS names', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [NEW] }).resolves({
      Reservations: [{ Instances: [relaunched({ PublicDnsName: '', PublicIpAddress: '13.200.9.9' })] }],
    });
    expect((await instanceCheck(check(), deps)).host).toBe('13.200.9.9');
  });

  it('treats a not-yet-visible instance as pending', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [NEW] }).rejects(Object.assign(new Error('nope'), { name: 'InvalidInstanceID.NotFound' }));
    expect(await instanceCheck(check(), deps)).toMatchObject({ ok: true, ready: false });
  });

  it('fails, keeping the instance ID for cleanup, when it stops or runs out of time', async () => {
    ec2.on(DescribeInstancesCommand, { InstanceIds: [NEW] }).resolves({ Reservations: [{ Instances: [relaunched({ State: { Name: 'terminated' } })] }] });
    expect(await instanceCheck(check(), deps)).toMatchObject({ ok: false, instanceId: NEW, error: 'i-0new is terminated instead of starting.' });

    ec2.on(DescribeInstancesCommand, { InstanceIds: [NEW] }).resolves({ Reservations: [{ Instances: [relaunched({ State: { Name: 'pending' } })] }] });
    clock = Date.parse(deadline()) + 1;
    expect(await instanceCheck(check(), deps)).toMatchObject({ ok: false, instanceId: NEW, error: 'i-0new did not start in time.' });
  });
});

describe('healthCheck', () => {
  const input = (instances: InstanceResult[] = [ran()]) => ({ ...ref(), deadline: deadline(), instances });

  it('asks the health path on the new host and builds the app URL from the project', async () => {
    answers = [{ healthy: true, detail: 'HTTP 200' }];
    const res = await healthCheck(input(), deps);
    expect(probes).toEqual([`http://${NEW_DNS}/health`]);
    expect(res).toEqual({ ok: true, ready: true, appUrl: `http://${NEW_DNS}/`, instanceId: NEW, error: null });
    expect(audits('HealthCheck')[0]!.result).toBe('success');
  });

  it('keeps waiting before the deadline, then gives the visitor a plain reason', async () => {
    expect(await healthCheck(input(), deps)).toMatchObject({ ok: true, ready: false, error: expect.stringMatching(/ECONNREFUSED/) });
    expect(audits('HealthCheck')).toHaveLength(0);

    clock = Date.parse(deadline()) + 1;
    const res = await healthCheck(input(), deps);
    expect(res).toMatchObject({ ok: false, error: 'The server started, but the app did not answer on port 80 within 18 minutes.' });
    expect(audits('HealthCheck')[0]!.details).toMatch(/start by itself on boot/);
  });

  it('fails right away when an instance could not start or has no public address', async () => {
    expect((await healthCheck(input([{ ...ran(), ok: false, error: 'boom' }]), deps)).error).toBe('Could not start i-0old (boom).');
    expect((await healthCheck(input([ran(NEW, null)]), deps)).error).toMatch(/no public address/);
    expect(probes).toHaveLength(0);
  });

  it('uses the app scheme only on the app port', () => {
    const https = { appScheme: 'https' as const, appPort: 443, healthCheckPath: '/health' };
    expect(healthUrl({ ...https, healthCheckPort: 443 }, 'h')).toBe('https://h/health');
    expect(healthUrl({ ...https, healthCheckPort: 8080 }, 'h')).toBe('http://h:8080/health');
  });
});

describe('finish', () => {
  const healthy = { ok: true, ready: true, appUrl: `http://${NEW_DNS}/`, instanceId: NEW, error: null };
  const unhealthy = { ok: false, ready: false, appUrl: null, instanceId: null, error: 'The server started, but the app did not answer.' };

  it('marks the project awake with its new address and releases the lock', async () => {
    expect(await finish({ ...ref(), instances: [ran()], health: healthy }, deps)).toEqual({
      status: 'awake',
      currentAppUrl: `http://${NEW_DNS}/`,
      outcome: 'ok',
    });
    expect(store.projects.get(P)).toMatchObject({ status: 'awake', currentAppUrl: `http://${NEW_DNS}/`, errorMessage: null });
    expect(store.locks.has(P)).toBe(false);
    expect(ec2.commandCalls(TerminateInstancesCommand)).toHaveLength(0);
  });

  it('stops only the copies Antraal launched for this project when the wake failed', async () => {
    const foreign = relaunched({ InstanceId: 'i-0notours', Tags: [{ Key: 'antraal:project', Value: P }, { Key: WOKEN_FROM_TAG_KEY, Value: OLD }] });
    ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [relaunched(), foreign] }] });
    const res = await finish({ ...ref(), instances: [ran()], health: unhealthy }, deps);

    expect(res).toMatchObject({ status: 'error', outcome: 'ok' });
    expect(ec2.commandCalls(TerminateInstancesCommand).map((c) => c.args[0].input.InstanceIds)).toEqual([[NEW]]);
    expect(store.projects.get(P)).toMatchObject({ status: 'error', currentAppUrl: null, errorMessage: unhealthy.error });
    expect(store.locks.has(P)).toBe(false);
    expect(audits('TerminateInstances')[0]).toMatchObject({ resourceId: OLD, result: 'success' });
  });

  it('still cleans up when the lock expired but no newer wake took it', async () => {
    ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [relaunched()] }] });
    clock = T0.getTime() + 21 * 60_000;
    await finish({ ...ref(), instances: [ran()], health: unhealthy }, deps);
    expect(ec2.commandCalls(TerminateInstancesCommand)).toHaveLength(1);
    expect(store.projects.get(P)!.status).toBe('error');
  });

  it('never terminates an antraal:system instance, and still records the result', async () => {
    ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [relaunched({ Tags: [...relaunched().Tags!, { Key: 'antraal:system', Value: 'true' }] })] }] });
    await finish({ ...ref(), instances: [ran()], health: unhealthy }, deps);
    expect(ec2.commandCalls(TerminateInstancesCommand)).toHaveLength(0);
    expect(audits('TerminateInstances')[0]!.result).toBe('failure');
    expect(store.projects.get(P)!.status).toBe('error');
  });

  it('touches nothing once another wake owns the project', async () => {
    const newer = buildWakeLock(P, nowEpochSeconds(T0) + 5);
    store.locks.set(P, newer);
    ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [relaunched()] }] });
    const res = await finish({ ...ref(), instances: [ran()], health: unhealthy }, deps);
    expect(res.outcome).toBe('lock-lost');
    expect(ec2.commandCalls(TerminateInstancesCommand)).toHaveLength(0);
    expect(store.projects.get(P)!.status).toBe('waking');
    expect(store.locks.get(P)).toEqual(newer);
  });
});

describe('failures', () => {
  it('records a crashed launch for that instance', async () => {
    const res = await recordFailure({ ...item(), action: 'RunInstances', error: { Error: 'Lambda.Unknown', Cause: '{"errorMessage":"Task timed out"}' } }, deps);
    expect(res).toEqual({ resourceId: OLD, instanceId: null, host: null, ok: false, ready: false, error: 'Starting i-0old stopped unexpectedly (Lambda.Unknown: Task timed out).' });
  });

  it('fail-safe never leaves the project waking with the lock held', async () => {
    expect(await failSafe({ ...ref(), error: { Error: 'States.Runtime' } }, deps)).toEqual({ outcome: 'ok' });
    expect(store.projects.get(P)).toMatchObject({ status: 'error', errorMessage: expect.stringMatching(/try again/) });
    expect(store.locks.has(P)).toBe(false);
  });

  it('routes each task to its step and rejects unknown steps', async () => {
    expect(await handleWakeStep({ step: 'load', ...ref() }, deps)).toMatchObject({ ok: true });
    await expect(handleWakeStep({ step: 'nope' } as never, deps)).rejects.toThrow(/Unknown wake step/);
  });
});
