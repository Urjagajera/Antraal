// Deploys everything Krisha's AWS account needs, in order, and prints the values to send back:
//
//   1. cdk bootstrap (ap-south-1)      4. AntraalCore (API, Lambdas, table, workflows, Cognito)
//   2. AntraalBudgets ($1 / $5 alerts) 5. dashboard build against the deployed API
//   3. AntraalDemo (the demo project)  6. AntraalWeb (dashboard on S3 + CloudFront)
//   then two smoke checks on the API.
//
// It only creates and updates. It never terminates, deletes or releases anything, so it is safe
// to run again (for example after a pull: unchanged stacks are skipped by CloudFormation).
//
//   node infra/scripts/deploy-everything.mjs --email you@example.com
//
// --email      address for the budget alerts and, on the first AntraalCore deploy only, the
//              dashboard admin (Cognito emails a temporary password). Never committed.
// --skip-demo     leave AntraalDemo alone (e.g. right after the spike, before resetting the demo).
// --skip-budgets  leave AntraalBudgets alone (if CloudFormation refuses it, make the same budget in
//                 the console: Billing -> Budgets, $5 monthly, alerts at $1 and $5).
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REGION = 'ap-south-1';
const STACKS = { budgets: 'AntraalBudgets', demo: 'AntraalDemo', core: 'AntraalCore', web: 'AntraalWeb' };
/** States where CloudFormation has no usable stack, so the next deploy creates it from scratch. */
const NOT_CREATED = new Set(['ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'CREATE_FAILED', 'DELETE_COMPLETE']);

const infraDir = fileURLToPath(new URL('..', import.meta.url));
const demoDir = fileURLToPath(new URL('../../demo', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const onWindows = process.platform === 'win32';
const timings = [];

function fail(message) {
  console.error(`\n✗ ${message}`);
  if (timings.length) console.error(`Finished before it stopped: ${timings.map((t) => t.step).join(', ')}.`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { email: null, skipDemo: false, skipBudgets: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--email' && argv[i + 1]) opts.email = argv[++i].trim();
    else if (arg.startsWith('--email=')) opts.email = arg.slice('--email='.length).trim();
    else if (arg === '--skip-demo') opts.skipDemo = true;
    else if (arg === '--skip-budgets') opts.skipBudgets = true;
    else fail(`Unknown argument "${arg}". Usage: node infra/scripts/deploy-everything.mjs --email you@example.com [--skip-demo] [--skip-budgets]`);
  }
  if (!opts.email) fail('Pass your email: node infra/scripts/deploy-everything.mjs --email you@example.com');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(opts.email)) fail(`"${opts.email}" does not look like an email address.`);
  return opts;
}

/** Runs a command with its output on screen. npm/npx are .cmd files on Windows and need a shell. */
function run(step, command, args, cwd) {
  console.log(`\n━━ ${step} ━━\n$ ${command} ${args.join(' ')}`);
  const started = Date.now();
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: onWindows && command !== 'aws' });
  if (result.error) fail(`${step}: could not start ${command} (${result.error.message}).`);
  if (result.status !== 0) fail(`${step} failed (exit ${result.status}). The error is printed above; send it to Claude without account IDs or keys.`);
  timings.push({ step, seconds: Math.round((Date.now() - started) / 1000) });
}

/** Runs a command quietly and returns its trimmed stdout, or null if it failed. */
function capture(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return result.status === 0 ? result.stdout.trim() : null;
}

function stackStatus(name) {
  return capture('aws', ['cloudformation', 'describe-stacks', '--region', REGION, '--stack-name', name, '--query', 'Stacks[0].StackStatus', '--output', 'text']);
}

function stackOutputs(name) {
  const raw = capture('aws', ['cloudformation', 'describe-stacks', '--region', REGION, '--stack-name', name, '--query', 'Stacks[0].Outputs', '--output', 'json']);
  const outputs = {};
  for (const o of raw ? JSON.parse(raw) ?? [] : []) outputs[o.OutputKey] = o.OutputValue;
  return outputs;
}

async function statusOf(url) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    return res.status;
  } catch (e) {
    return `no answer (${e.message})`;
  }
}

function checkTools() {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 22) fail(`Node ${process.versions.node} is too old: install Node 22 or newer.`);
  if (!existsSync(new URL('../../node_modules/aws-cdk-lib/package.json', import.meta.url))) {
    fail('Dependencies are missing: run "npm install" in the repo root first.');
  }
  if (capture('aws', ['--version']) === null) {
    fail('The AWS CLI was not found. Install AWS CLI v2, then run "aws configure" (or "aws sso login").');
  }
  const account = capture('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']);
  if (!account || !/^\d{12}$/.test(account)) {
    fail('The AWS CLI is not logged in: "aws sts get-caller-identity" failed. Run "aws configure" (or "aws sso login") and try again.');
  }
  return account;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const account = checkTools();
  console.log(`Deploying into AWS account ********${account.slice(-4)}, region ${REGION}.`);

  run('1/6 CDK bootstrap', 'npx', ['cdk', 'bootstrap', `aws://${account}/${REGION}`], infraDir);
  if (opts.skipBudgets) console.log('\n━━ 2/6 Budget alerts ━━\nSkipped (--skip-budgets).');
  else run('2/6 Budget alerts', 'npx', ['cdk', 'deploy', STACKS.budgets, '-c', `budgetEmail=${opts.email}`, '--require-approval', 'never'], infraDir);
  if (opts.skipDemo) console.log('\n━━ 3/6 Demo project ━━\nSkipped (--skip-demo).');
  else run('3/6 Demo project', 'npx', ['cdk', 'deploy', STACKS.demo, '--require-approval', 'never'], demoDir);

  // The admin user is created only on the first deploy: passing adminEmail again would try to
  // create the same user and fail the deploy (infra/README.md, step 2).
  const coreBefore = stackStatus(STACKS.core);
  const firstCore = coreBefore === null || NOT_CREATED.has(coreBefore);
  const coreArgs = ['cdk', 'deploy', STACKS.core, '--require-approval', 'never', '--outputs-file', 'cdk-outputs.json'];
  if (firstCore) coreArgs.push('-c', `adminEmail=${opts.email}`);
  run('4/6 Backend (AntraalCore)', 'npx', coreArgs, infraDir);

  run('5/6 Dashboard build', 'node', ['scripts/build-dashboard.mjs'], infraDir);
  run('6/6 Dashboard hosting (AntraalWeb)', 'npx', ['cdk', 'deploy', STACKS.web, '--require-approval', 'never'], infraDir);

  const core = stackOutputs(STACKS.core);
  const web = stackOutputs(STACKS.web);
  const demo = opts.skipDemo ? {} : stackOutputs(STACKS.demo);
  const api = core.ApiUrl ? core.ApiUrl.replace(/\/?$/, '/') : null;
  const projects = api ? await statusOf(`${api}projects`) : 'no ApiUrl';
  const wakePage = api ? await statusOf(`${api}w/does-not-exist`) : 'no ApiUrl';
  const ok = (got, want) => (got === want ? `${got} (ok)` : `${got} (expected ${want})`);

  console.log(`
━━━━━━━━━━━━━━━━━━━━ Send this block to Claude ━━━━━━━━━━━━━━━━━━━━
ApiUrl:           ${core.ApiUrl ?? '-'}
WakeLinkBase:     ${core.WakeLinkBase ?? '-'}
UserPoolId:       ${core.UserPoolId ?? '-'}
UserPoolClientId: ${core.UserPoolClientId ?? '-'}
DashboardUrl:     ${web.DashboardUrl ?? '-'}
Demo AppUrl:      ${demo.AppUrl ?? (opts.skipDemo ? 'skipped' : '-')}
Demo InstanceId:  ${demo.InstanceId ?? (opts.skipDemo ? 'skipped' : '-')}
Check /projects:  ${ok(projects, 401)}
Check wake page:  ${ok(wakePage, 404)}
Admin user:       ${firstCore ? 'created now: Cognito emailed you a temporary password' : 'already existed (kept)'}
Timings:          ${timings.map((t) => `${t.step.replace(/^\d\/\d /, '')} ${t.seconds}s`).join(', ')}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
(No account ID or keys in it, so it is safe to paste.)`);
}

main().catch((e) => fail(e?.stack ?? String(e)));
