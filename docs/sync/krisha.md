# Sync — Krisha (all AWS tasks)

Owns: `infra/`, sleep + wake Step Functions workflows, `demo/`, AWS account setup, deploys, go/no-go spike, end-to-end runs, cost cleanup.
See `docs/ACTION_PLAN.md` §3–§4.

## Done
- Dec 17: **`demo/`**: CDK app `AntraalDemo` (own VPC, no NAT): t3.micro running the Campus Guestbook (Node 22 via systemd), Elastic IP, unattached 1 GiB EBS, on-demand DynamoDB table, `notes-digest` Lambda. Everything tagged `project=antraal-demo`. User data is idempotent (it re-runs on every relaunched instance). Not deployed yet.
- Dec 17: **go/no-go spike**: `npx tsx demo/scripts/spike.ts` + runbook `docs/spike.md`. Uses `buildEc2Manifest` / `buildRunInstancesInput` from core on real AWS responses.
- 30 tests in `demo/test/` (app, stack template, user data, spike with mocked EC2). Whole repo: 150 tests passing, typecheck clean.

## Changed in shared code
- Root `package.json`: workspaces now `packages/*` + `demo`; `typecheck` also checks `demo`.
- Root `vitest.config.ts`: also picks up `demo/test/**` and `infra/test/**`.
- `.gitignore`: `demo/scripts/out/` (spike reports have account-specific IDs).
- Nothing changed in `packages/`.

## Need from Urja
- `buildRunInstancesInput()` returns `InstanceType: string`, but `RunInstancesCommandInput` wants the SDK's `_InstanceType` union, so it doesn't type-check when passed straight to `new RunInstancesCommand(...)`. I cast it in the spike for now. Could core type it as `RunInstancesCommandInput`-compatible (e.g. `InstanceType: manifest.instanceType as _InstanceType`), or is the cast fine for the wake workflow too?
- Where should the sleep/wake **workflow step Lambdas** live? `packages/functions` is your folder. My plan: a new `packages/workflows` package owned by me, importing `@antraal/core` and your `lib/db.ts` helpers. Shout in an `ask:krisha` issue if you'd rather have them elsewhere.

## Deployed values (fill in after deploy)
- Region: ap-south-1
- API base URL:
- Cognito user pool ID:
- Cognito app client ID:
- Dashboard (CloudFront) URL:

## Next
- AWS setup on my PC: CLI v2 + `aws configure` (ap-south-1), Budgets alarms $1/$5, `cdk bootstrap`.
- Deploy `AntraalDemo`, post a few notes, run the spike before **Dec 18, 1 PM** and write the result here.
- `infra/` CDK: `AntraalCore` (DynamoDB `antraal`, S3, Cognito, HTTP API with discovery / projects / planner / wake-link Lambdas), `AntraalWeb` (S3 + CloudFront with SPA fallback), all tagged `antraal:system=true`.
