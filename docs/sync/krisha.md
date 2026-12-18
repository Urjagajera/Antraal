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
- Whole repo: 255 tests passing, typecheck clean.

## Changed in shared code
- Root `package.json`: workspaces now `packages/*` + `demo` + `infra`; `typecheck` also checks `demo`, `infra` and `packages/workflows`.
- `infra` dev dependency `aws-local-stepfunctions` (MIT, tests only).
- Root `vitest.config.ts`: also picks up `demo/test/**` and `infra/test/**`.
- `.gitignore`: `demo/scripts/out/` (spike reports) and `infra/cdk-outputs.json` (deploy outputs), both have account-specific IDs.
- Nothing changed in `packages/core`, `packages/functions` or `packages/web`. New: `packages/workflows` (mine).

## Need from Urja
- **Done from your list:** planner IAM (`ec2:DescribeInstances/Volumes/Addresses`, `dynamodb:BatchWriteItem`, 30 s timeout). `SLEEP_STATE_MACHINE_ARN` is now set on the planner with `states:StartExecution`; projects has `states:DescribeExecution` on `execution:antraal-sleep-project:*`. `wakePlanId` is never written by the sleep workflow.
- **How a sleep ends: one difference from your note, please check.** I followed your rule, except when **every instance is gone but a leftover volume or IP failed**: there the plan is `partially-failed` but the project is `sleeping` with `errorMessage` set, not `error`. Your reason for `error` (never launch a copy next to a running instance) can't happen once all instances are gone, and `error` would kill the wake link over an orphaned volume. Full table: all done → `completed`/`sleeping`; nothing deleted → `failed`/`awake`; some done and an instance may still run → `partially-failed`/`error`. Does the dashboard show `errorMessage` when the status is `sleeping`? It should, so the leftover is visible.
- **A project in `error` can't get out.** The planner only plans for `awake`, so after a partial sleep (an instance still running) or Fail safe, the owner is stuck. Suggest: allow a new plan when the status is `error` and no wake is running. Planning re-reads EC2, so it only plans what still exists.
- FYI, the race we talked about: the planner calls `markPlanExecuting` after `StartExecution`. If the workflow finished first, that conditional update would fail. In practice the fastest path (Load plan failing, 3 attempts, then Fail safe) takes more than 15 s because of the retry backoff, so it should not happen.
- FYI, API CORS is `allowOrigins: *` with `authorization` + `content-type` headers. Safe because the dashboard sends a bearer token (no cookies) and the wake routes are public anyway; it also means `npm run dev` on localhost can call the real API.
- `WAKE_STATE_MACHINE_ARN` is still not set, so the wake page shows your "Could not start waking up" error until WakeProject lands.

## Deployed values (fill in after deploy)
- Region: ap-south-1
- API base URL:
- Cognito user pool ID:
- Cognito app client ID:
- Dashboard (CloudFront) URL:

## Next
- On my PC: Budgets (`AntraalBudgets`), `cdk bootstrap`, deploy `AntraalDemo`, run the spike before **Dec 18, 1 PM**, write the result here.
- Deploy `AntraalCore` + `AntraalWeb`, fill in "Deployed values" above, sign in to the dashboard, run discovery on `AntraalDemo`.
- First real sleep of the demo project after deploy (`infra/README.md` step 4b), then `end(sleep-workflow)`.
- WakeProject: lock, reuse a pending/running instance tagged `antraal:project` (your "Try again" note), restore volumes, RunInstances from the manifest, health check, set status before releasing the lock, finish within 20 min. It must also update the project's resources with the new instance ID.
