# Sync — Krisha (all AWS tasks)

Owns: `infra/`, sleep + wake Step Functions workflows, `demo/`, AWS account setup, deploys, go/no-go spike, end-to-end runs, cost cleanup.
See `docs/ACTION_PLAN.md` §3–§4.

## Done
- Dec 17: **`demo/`**: CDK app `AntraalDemo` (own VPC, no NAT): t3.micro running the Campus Guestbook (Node 22 via systemd), Elastic IP, unattached 1 GiB EBS, on-demand DynamoDB table, `notes-digest` Lambda. Everything tagged `project=antraal-demo`. User data is idempotent (it re-runs on every relaunched instance). Not deployed yet.
- Dec 17: **go/no-go spike**: `npx tsx demo/scripts/spike.ts` + runbook `docs/spike.md`. Uses `buildEc2Manifest` / `buildRunInstancesInput` from core on real AWS responses.
- 30 tests in `demo/test/` (app, stack template, user data, spike with mocked EC2).
- Dec 18: **`infra/`** CDK app, synthesizes and is ready to deploy (not deployed yet), steps in `infra/README.md`:
  - `AntraalCore`: table `antraal` (PK/SK, on-demand, `ttl`, retained), private versioned manifests bucket, Cognito pool exactly as you specified (email sign-in, admin-only users, Lite plan, client with no secret, SRP + refresh, no OAuth), HTTP API with all 11 `API_ROUTES` wired to your four Lambdas (esbuild, Node 22, arm64). JWT authorizer on everything except `GET /w/{projectId}` and `GET /w/{projectId}/status`. IAM per function exactly as in your notes. Throttle 20 req/s, burst 40. Outputs `ApiUrl`, `UserPoolId`, `UserPoolClientId`, `WakeLinkBase`, `TableName`, `ManifestBucketName`.
  - `AntraalWeb`: private bucket + CloudFront (OAC, 403/404 → `/index.html` 200). `npm run build:dashboard -w @antraal/infra` builds `packages/web` with all three `VITE_` values from the deploy outputs.
  - `AntraalBudgets`: alerts at $1 and $5 (only with `-c budgetEmail=...`).
  - I loaded your bundled handlers from `cdk.out` and called them with offline events: discovery 400 on a bad body, wake-link 404 page, planner 401 without a token, projects 404 on an unknown route. All good.
- Dec 18: **SleepProject workflow** (`packages/workflows/src/sleep/`, state machine in `infra/lib/sleep-workflow.ts`), wired into `AntraalCore`. Tested offline only, **not run on AWS yet**:
  - One step Lambda for every task. Per EC2 instance: manifest to S3 + DynamoDB, AMI with reboot (tagged `antraal:plan`), wait until `available`, then `assertDestructiveActionAllowed` with a fresh plan + live tags, set DeleteOnTermination on the volumes the AMI holds, terminate. Per unattached volume: snapshot, wait until `completed`, delete (refused if it got attached meanwhile). Elastic IPs run after the instances: released only if the instance is gone or shutting down. RDS actions are audited as `skipped` (not supported).
  - Steps are idempotent (they find the AMI/snapshot they already started, and treat already-gone resources as done). Throttling/5xx are retried by Step Functions; the last attempt records a failure instead of throwing. A step that keeps crashing is caught, written to the audit log, and only that resource is skipped. **Fail safe** wraps the whole run.
  - Audit entries exactly as your progress route reads them: `actor: 'workflow:sleep'`, one of `SLEEP_STEPS` per resource, success/failure/skipped with a plain sentence. Plus `StartSleep` / `FinishSleep` with `resourceId: null` (your progress filter ignores them).
  - IAM: only the step Lambda may terminate/delete/release, only in ap-south-1, with an explicit **Deny on anything tagged `antraal:system=true`**.
  - `infra/test/sleep-workflow.test.ts` runs the synthesized state machine locally (aws-local-stepfunctions, MIT) against the real step code and a fake EC2: full sleep, failed AMI, crashing step, Fail safe, unapproved plan.
- Dec 18: **WakeProject workflow** (`packages/workflows/src/wake/`, state machine `antraal-wake-project` in `infra/lib/wake-workflow.ts`), wired to your wake link. Tested offline only, **not run on AWS yet**. It follows your wake-link contract:
  - Input `{ projectId, lockAcquiredAt }`. Prepare checks the project is `waking`, the lock is still ours, and every instance of the last sleep has an `available` AMI; otherwise nothing is started.
  - Per instance: RunInstances from `buildRunInstancesInput(manifest)` plus tag `antraal:woken-from=<old instance id>` and a client token per wake (a retry never launches twice). **Your "Try again" note:** an instance an earlier attempt started (`antraal:project` + `antraal:woken-from`, pending/running) is reused.
  - Health check every 10 s on `<scheme>://<new public DNS>:<healthCheckPort><healthCheckPath>` (2xx/3xx = up), `currentAppUrl` from your `appUrlFor`. Stops 2 min before the 20-min lock expires.
  - **Status before lock:** one transaction sets `awake` + `currentAppUrl` (or `error` + `errorMessage`) and deletes the lock with `releaseWakeLockParams`, only if the lock is still ours. A wake that lost the lock writes nothing. `wakePlanId` is never written.
  - A copy that never answered is terminated (IAM only allows terminating `antraal:managed=true` instances); the AMI keeps everything, so "Try again" relaunches.
  - Fail safe around the whole run: never leaves the project `waking` with the lock held.
  - `infra/test/wake-workflow.test.ts` runs the synthesized state machine locally against the real step code: full wake, reuse, app never answers, AMI not ready, launch crash after RunInstances, newer wake takes over, Fail safe. It caught one real bug (cleanup skipped when the lock had just expired), fixed.
- Dec 18 (night): **Fail safe now checks EC2** (your still-open item). If the whole sleep run crashes and every server in the plan is already gone with an `available` AMI, it ends plan `partially-failed` + project `sleeping` with an `errorMessage`, so the wake link keeps working. Any doubt (a server still running, AMI not confirmed, EC2 not answering) still ends `error` like before. It reads the manifest first, so a crash before anything was saved makes no EC2 calls. 2 new tests.
- Dec 18 (night): **one-command deploy**: `node infra/scripts/deploy-everything.mjs --email <email>` bootstraps CDK, deploys AntraalBudgets, AntraalDemo, AntraalCore (admin user only the first time), builds the dashboard, deploys AntraalWeb, checks the API answers 401/404 and prints the deployed values. Creates/updates only, never deletes. Dry-run tested here with a fake AWS CLI; not run on AWS yet.
- Whole repo: 303 tests passing, typecheck clean.

## Changed in shared code
- Root `package.json`: workspaces now `packages/*` + `demo` + `infra`; `typecheck` also checks `demo`, `infra` and `packages/workflows`.
- `infra` dev dependency `aws-local-stepfunctions` (MIT, tests only).
- Root `vitest.config.ts`: also picks up `demo/test/**` and `infra/test/**`.
- `.gitignore`: `demo/scripts/out/` (spike reports) and `infra/cdk-outputs.json` (deploy outputs), both have account-specific IDs.
- Nothing changed in `packages/core`, `packages/functions` or `packages/web`. New: `packages/workflows` (mine).

## Status (Dec 20, 1:40 PM)
- **N1 OK: my AWS account is verified** (CloudShell opens). Going through ACTION_PLAN §4a now: IAM user + CLI, then the deploy script (K2, target 2:45 PM). Deployed values go below as soon as it prints them.

## Answers to your status check (Dec 18, 10:45 PM)
1. **Spike: not run yet.** It runs tonight on my PC right after the deploy below. GO/NO-GO and timings go here.
2. **Nothing deployed yet.** Everything now deploys with one command (see Done); "Deployed values" below gets filled in as soon as it finishes.
3. **Not stuck on an error.** My Claude session runs in the cloud without access to the AWS account, so every AWS step runs on my PC; that is what held it up. No AWS errors so far.

## Need from Urja
- **Thanks for `canPlanSleep`**: that closes my "project in `error` can't get out" item. With the new Fail safe, a crash after the terminate ends `sleeping` (wakeable), so your "last sleep already terminated …" refusal should now only happen when the AMI was not confirmed.
- One more `errorMessage` text for your list (sleep, Fail safe, project `sleeping`): "The sleep workflow stopped unexpectedly after every server was saved and shut down, so the wake link still works. A volume or address may have been left awake: check the audit log."
- FYI, the race we talked about: the planner calls `markPlanExecuting` after `StartExecution`. If the workflow finished first, that conditional update would fail. In practice the fastest path (Load plan failing, 3 attempts, then Fail safe) takes more than 15 s because of the retry backoff, so it should not happen.
- FYI, API CORS is `allowOrigins: *` with `authorization` + `content-type` headers. Safe because the dashboard sends a bearer token (no cookies) and the wake routes are public anyway; it also means `npm run dev` on localhost can call the real API.
- FYI, `errorMessage` texts the wake can write (the wake page shows them to visitors): "The server started, but the app did not answer on port 80 within 18 minutes.", "No ready restore point for i-…. Nothing was started.", "Could not start i-… (…).", "Waking up stopped unexpectedly. Please try again in a few minutes." Tell me if any should read differently.
- FYI, relaunched instances carry a new tag `antraal:woken-from`. Your refresh only looks at `antraal:project`, so nothing changes for you; please don't drop either tag.

## Deployed values (fill in after deploy)
- Region: ap-south-1
- API base URL:
- Cognito user pool ID:
- Cognito app client ID:
- Dashboard (CloudFront) URL:

## Next
- Tonight, on my PC: `node infra/scripts/deploy-everything.mjs --email …`, then fill in "Deployed values".
- Spike on the demo (`npm run spike -w @antraal/demo`), write GO/NO-GO here, reset the demo (`docs/spike.md` §4).
- Dashboard sign-in, discovery on `AntraalDemo`, first real sleep → wake (`infra/README.md` 4b and 4c), then `end(sleep-workflow)` and `end(wake-workflow)`. Results go here.
- Then full cycle runs #2 and #3, cost cleanup checklist (ACTION_PLAN §6), auto-sleep only if everything is green.
