/**
 * Runs the synthesized WakeProject definition locally (aws-local-stepfunctions) against the real
 * step code in packages/workflows, with a fake EC2 and a scripted HTTP check.
 */
import {
  DescribeInstancesCommand,
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type DescribeInstancesCommandInput,
  type RunInstancesCommandInput,
  type Tag,
  type TerminateInstancesCommandInput,
} from '@aws-sdk/client-ec2';
import { buildWakeLock, nowEpochSeconds } from '@antraal/core';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_STEP_RETRIES } from '../../packages/workflows/src/sleep/errors';
import type { MemoryManifestFiles } from '../../packages/workflows/src/sleep/store';
import { OLD, P, sleptProject } from '../../packages/workflows/src/wake/fixtures';
import { handleWakeStep, type WakeEvent } from '../../packages/workflows/src/wake/handler';
import type { ProbeResult } from '../../packages/workflows/src/wake/probe';
import type { WakeDeps } from '../../packages/workflows/src/wake/steps';
import type { MemoryWakeStore } from '../../packages/workflows/src/wake/store';
import { WAKE_STATE_MACHINE_NAME, WORKFLOW_STEP_RETRIES } from '../lib/config';
import { allStates, loadDefinition, localMachine, localOverrides } from './asl';

const { resource, definition } = loadDefinition(WAKE_STATE_MACHINE_NAME);
const states = allStates(definition);
const taskNames = states.filter(([, s]) => s.Type === 'Task').map(([n]) => n);

// --- A fake EC2 that launches, reports state and terminates ----------------------------------------
type FakeInstance = { InstanceId: string; state: string; pendingPolls: number; Tags: Tag[]; dns: string };
const ec2 = mockClient(EC2Client);
const tagOf = (i: FakeInstance, key: string) => i.Tags.find((t) => t.Key === key)?.Value;

function fakeEc2(opts: { pendingPolls?: number; existing?: FakeInstance[] } = {}) {
  const instances: FakeInstance[] = [...(opts.existing ?? [])];
  const byToken = new Map<string, string>();
  const view = (i: FakeInstance) => ({ InstanceId: i.InstanceId, State: { Name: i.state as 'running' }, PublicDnsName: i.state === 'running' ? i.dns : '', Tags: i.Tags });
  ec2.reset();
  ec2.on(DescribeInstancesCommand).callsFake((input: DescribeInstancesCommandInput) => {
    if (input.InstanceIds) {
      const i = instances.find((x) => x.InstanceId === input.InstanceIds![0]);
      if (!i) throw Object.assign(new Error('not found'), { name: 'InvalidInstanceID.NotFound' });
      if (i.state === 'pending' && i.pendingPolls-- <= 0) i.state = 'running';
      return { Reservations: [{ Instances: [view(i)] }] };
    }
    const f = Object.fromEntries((input.Filters ?? []).map((x) => [x.Name!, x.Values!]));
    const matches = instances.filter((i) =>
      Object.entries(f).every(([name, values]) =>
        name === 'instance-state-name' ? values.includes(i.state) : values.includes(tagOf(i, name.replace(/^tag:/, '')) ?? ''),
      ),
    );
    return { Reservations: matches.length ? [{ Instances: matches.map(view) }] : [] };
  });
  ec2.on(RunInstancesCommand).callsFake((input: RunInstancesCommandInput) => {
    const known = byToken.get(input.ClientToken!);
    if (known) return { Instances: [{ InstanceId: known }] };
    const n = instances.length + 1;
    const InstanceId = `i-0new${n}`;
    byToken.set(input.ClientToken!, InstanceId);
    const Tags = input.TagSpecifications!.find((t) => t.ResourceType === 'instance')!.Tags!;
    instances.push({ InstanceId, state: 'pending', pendingPolls: opts.pendingPolls ?? 1, Tags, dns: `ec2-new${n}.ap-south-1.compute.amazonaws.com` });
    return { Instances: [{ InstanceId }] };
  });
  ec2.on(TerminateInstancesCommand).callsFake((input: TerminateInstancesCommandInput) => {
    for (const id of input.InstanceIds ?? []) instances.find((i) => i.InstanceId === id)!.state = 'shutting-down';
    return {};
  });
  return instances;
}

// --- Store, clock, HTTP check -------------------------------------------------------------------------
const T0 = new Date('2026-12-19T05:00:00.000Z');
let store: MemoryWakeStore;
let files: MemoryManifestFiles;
let lockAcquiredAt: string;
let clock: number;
let deps: WakeDeps;
let probes: string[];
let probe: (url: string) => ProbeResult;
let invocations: WakeEvent['step'][];

beforeEach(async () => {
  ({ store, files, lockAcquiredAt } = await sleptProject(T0));
  clock = T0.getTime() + 2000;
  probes = [];
  probe = () => ({ healthy: true, detail: 'HTTP 200' });
  invocations = [];
  let id = 0;
  deps = {
    ec2: new EC2Client({ region: 'ap-south-1' }),
    store,
    files,
    probe: async (url) => {
      probes.push(url);
      return probe(url);
    },
    now: () => new Date(clock),
    newId: () => `a${++id}`,
  };
});

/** Runs the whole state machine. `crash` makes the Lambda throw for one step (optionally after doing its work). */
function runWake(crash?: { step: WakeEvent['step']; afterWork?: boolean }) {
  const invoke = async (payload: unknown) => {
    const input = payload as WakeEvent;
    invocations.push(input.step);
    if (input.step === crash?.step) {
      if (crash.afterWork) await handleWakeStep(input, deps);
      throw new Error('Task timed out after 60.00 seconds');
    }
    return handleWakeStep(input, deps);
  };
  return localMachine(definition).run(
    { projectId: P, lockAcquiredAt },
    // Step Functions sets RetryCount per attempt; the runner does not, so every attempt reads 0.
    { overrides: localOverrides(definition, invoke), context: { State: { RetryCount: 0 } } },
  ).result;
}

const actions = () => store.audits.map((a) => `${a.action}:${a.result}`);

describe('WakeProject definition', () => {
  it('is named as the wake link expects, and retries as often as the steps assume', () => {
    expect(resource.Properties.StateMachineName).toBe(WAKE_STATE_MACHINE_NAME);
    expect(WORKFLOW_STEP_RETRIES).toBe(MAX_STEP_RETRIES);
    for (const name of taskNames) expect(states.find(([n]) => n === name)![1].Retry?.[0]?.MaxAttempts, name).toBe(WORKFLOW_STEP_RETRIES);
  });

  it('catches a crash in each per-instance step, and around the whole run', () => {
    for (const name of ['Start instance', 'Is instance running?']) expect(states.find(([n]) => n === name)![1].Catch, name).toHaveLength(1);
    expect(definition.States['Wake project']!.Catch).toHaveLength(1);
  });

  it('gives up well inside the 20-minute wake lock', () => {
    // The steps stop at the deadline (lock - 2 min); the 25-minute execution timeout is only a backstop.
    expect((definition as unknown as { TimeoutSeconds: number }).TimeoutSeconds).toBe(25 * 60);
  });
});

describe('WakeProject, run locally against the real step code', () => {
  it('relaunches the instance, waits for the app, then marks the project awake and frees the lock', async () => {
    const instances = fakeEc2({ pendingPolls: 2 });
    let calls = 0;
    probe = () => (++calls < 3 ? { healthy: false, detail: 'connect ECONNREFUSED' } : { healthy: true, detail: 'HTTP 200' });

    const outcome = await runWake();
    const url = 'http://ec2-new1.ap-south-1.compute.amazonaws.com/';
    expect(outcome).toEqual({ status: 'awake', currentAppUrl: url, outcome: 'ok' });
    expect(store.projects.get(P)).toMatchObject({ status: 'awake', currentAppUrl: url, errorMessage: null, wakePlanId: 'plan1' });
    expect(store.locks.has(P)).toBe(false);

    expect(instances).toHaveLength(1);
    expect(instances[0]).toMatchObject({ state: 'running' });
    expect(tagOf(instances[0]!, 'antraal:woken-from')).toBe(OLD);
    expect(probes).toEqual(Array(3).fill('http://ec2-new1.ap-south-1.compute.amazonaws.com/health'));
    expect(actions()).toEqual(['PrepareWake:success', 'RunInstances:success', 'InstanceRunning:success', 'HealthCheck:success', 'FinishWake:success']);
  });

  it('reuses the copy an earlier attempt left running ("Try again")', async () => {
    const leftover: FakeInstance = {
      InstanceId: 'i-0earlier',
      state: 'running',
      pendingPolls: 0,
      dns: 'ec2-earlier.ap-south-1.compute.amazonaws.com',
      Tags: [
        { Key: 'antraal:project', Value: P },
        { Key: 'antraal:managed', Value: 'true' },
        { Key: 'antraal:woken-from', Value: OLD },
      ],
    };
    const instances = fakeEc2({ existing: [leftover] });
    const outcome = await runWake();
    expect(outcome).toMatchObject({ status: 'awake', currentAppUrl: 'http://ec2-earlier.ap-south-1.compute.amazonaws.com/' });
    expect(instances).toHaveLength(1);
    expect(ec2.commandCalls(RunInstancesCommand)).toHaveLength(0);
  });

  it('stops the copy that never answered, explains why, and frees the lock for "Try again"', async () => {
    const instances = fakeEc2();
    probe = () => {
      clock += 5 * 60_000; // each round takes the clock 5 minutes closer to the deadline
      return { healthy: false, detail: 'connect ECONNREFUSED' };
    };
    const outcome = await runWake();

    expect(outcome).toMatchObject({ status: 'error', currentAppUrl: null, outcome: 'ok' });
    expect(instances[0]!.state).toBe('shutting-down');
    expect(store.projects.get(P)).toMatchObject({
      status: 'error',
      errorMessage: 'The server started, but the app did not answer on port 80 within 18 minutes.',
    });
    expect(store.locks.has(P)).toBe(false);
    expect(actions()).toContain('TerminateInstances:success');
  });

  it('starts nothing when an AMI is not ready, and says so', async () => {
    fakeEc2();
    store.manifests.get(`${P}/${OLD}`)!.restorePointState = 'pending';
    const outcome = await runWake();

    expect(outcome).toMatchObject({ status: 'error', outcome: 'ok' });
    expect(ec2.calls()).toHaveLength(0);
    expect(store.projects.get(P)!.errorMessage).toBe('No ready restore point for i-0old. Nothing was started.');
    expect(store.locks.has(P)).toBe(false);
  });

  it('cleans up after a launch step that crashed after RunInstances went through', async () => {
    const instances = fakeEc2();
    const outcome = await runWake({ step: 'launch', afterWork: true });

    // The retries reuse the same instance (client token / tag), so there is only ever one copy.
    expect(invocations.filter((s) => s === 'launch')).toHaveLength(1 + WORKFLOW_STEP_RETRIES);
    expect(instances).toHaveLength(1);
    expect(instances[0]!.state).toBe('shutting-down');
    expect(outcome).toMatchObject({ status: 'error' });
    expect(store.projects.get(P)!.errorMessage).toMatch(/Could not start i-0old \(Starting i-0old stopped unexpectedly/);
  });

  it('leaves everything to the newer wake if the lock was taken over meanwhile', async () => {
    const instances = fakeEc2();
    const newer = buildWakeLock(P, nowEpochSeconds(T0) + 60);
    probe = () => {
      store.locks.set(P, newer);
      clock += 20 * 60_000;
      return { healthy: false, detail: 'connect ECONNREFUSED' };
    };
    const outcome = await runWake();

    expect(outcome).toMatchObject({ outcome: 'lock-lost' });
    expect(instances[0]!.state).toBe('running');
    expect(store.projects.get(P)!.status).toBe('waking');
    expect(store.locks.get(P)).toEqual(newer);
  });

  it('never leaves the project waking: a crash outside the steps goes to Fail safe', async () => {
    fakeEc2();
    await expect(runWake({ step: 'health-check' })).rejects.toThrow(/WakeFailed|stopped unexpectedly/);
    expect(invocations.slice(-4)).toEqual(['health-check', 'health-check', 'health-check', 'fail-safe']);
    expect(store.projects.get(P)).toMatchObject({ status: 'error', errorMessage: expect.stringMatching(/try again/) });
    expect(store.locks.has(P)).toBe(false);
  });
});
