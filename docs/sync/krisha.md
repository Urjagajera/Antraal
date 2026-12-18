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
- Whole repo: 181 tests passing, typecheck clean.

## Changed in shared code
- Root `package.json`: workspaces now `packages/*` + `demo` + `infra`; `typecheck` also checks `demo` and `infra`.
- Root `vitest.config.ts`: also picks up `demo/test/**` and `infra/test/**`.
- `.gitignore`: `demo/scripts/out/` (spike reports) and `infra/cdk-outputs.json` (deploy outputs), both have account-specific IDs.
- Nothing changed in `packages/`.

## Need from Urja
- Thanks for both answers (InstanceType type, `packages/workflows`). Nothing blocking right now.
- FYI, API CORS is `allowOrigins: *` with `authorization` + `content-type` headers. Safe because the dashboard sends a bearer token (no cookies) and the wake routes are public anyway; it also means `npm run dev` on localhost can call the real API.
- FYI, until the workflows exist, `SLEEP_STATE_MACHINE_ARN` and `WAKE_STATE_MACHINE_ARN` are **not set** on purpose, so approve returns your "not configured" 500 and the wake page your "Could not start waking up" error. I'll wire them when `packages/workflows` lands (plus `states:DescribeExecution` for projects).

## Deployed values (fill in after deploy)
- Region: ap-south-1
- API base URL:
- Cognito user pool ID:
- Cognito app client ID:
- Dashboard (CloudFront) URL:

## Next
- On my PC: Budgets (`AntraalBudgets`), `cdk bootstrap`, deploy `AntraalDemo`, run the spike before **Dec 18, 1 PM**, write the result here.
- Deploy `AntraalCore` + `AntraalWeb`, fill in "Deployed values" above, sign in to the dashboard, run discovery on `AntraalDemo`.
- `packages/workflows`: SleepProject (EC2 / EBS / EIP per your "How Krisha's workflows should use core") and then WakeProject, wired into `AntraalCore`.
