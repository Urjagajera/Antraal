# infra: the CDK app that deploys Antraal

Everything Antraal itself needs, in `ap-south-1`. Every resource is tagged
`antraal:system=true`, so Antraal's own discovery skips it and no workflow ever touches it
(safety rule 4).

| Stack | What's in it |
|---|---|
| `AntraalCore` | DynamoDB table `antraal`, S3 bucket for manifests, Cognito user pool (one admin, Lite plan), HTTP API with the discovery / projects / planner / wake-link Lambdas from `packages/functions`, and the SleepProject workflow (`lib/sleep-workflow.ts`, steps in `packages/workflows`). |
| `AntraalWeb` | Private S3 bucket + CloudFront (OAC, SPA fallback) for the dashboard build. No references to `AntraalCore`. |
| `AntraalBudgets` | One monthly AWS Budget: email at $1 and $5 actual spend, and when the month is forecast over $5. Only created when you pass `budgetEmail`. |

**Not here yet:** the WakeProject workflow. Until it lands, the wake page shows *"Could not
start waking up"* before anything is changed.

## SleepProject (state machine `antraal-sleep-project`)

Started by the planner when a plan is approved, with `{ projectId, planId }`:

1. **Load plan**: refuses anything that is not approved.
2. **In parallel**: each EC2 instance (save config to S3, AMI with reboot, wait until
   `available`, terminate) and each unattached EBS volume (snapshot, wait until `completed`,
   delete). Polls every 30 s; gives up on an AMI after 45 min and a snapshot after 60 min and
   leaves that resource alone.
3. **Elastic IPs**: recorded and released, after the instances (a release fails while in use).
4. **Finish**: plan `completed` / `partially-failed` / `failed`; project `sleeping`, `awake`
   (nothing was deleted) or `error`.

Every step is the same Lambda. Before each delete it re-reads the plan, the live tags and the
restore point (`assertDestructiveActionAllowed`). Steps are safe to retry. A step that keeps
crashing is written to the audit log and only that resource is skipped. **Fail safe** catches
anything else, so a crash never leaves a project stuck in `sleeping-in-progress`.

IAM: only this Lambda may terminate/delete/release, only in `ap-south-1`, and an explicit Deny
blocks every such call on anything tagged `antraal:system=true`.

## API routes

All from `API_ROUTES` in `packages/core/src/api.ts` (a test fails if one is missing).
Everything needs the Cognito access token except the two wake routes.

| Route | Lambda | Auth |
|---|---|---|
| `POST /discovery` | discovery (60 s timeout) | JWT |
| `GET /projects`, `POST /projects`, `GET /projects/{projectId}`, `.../audit`, `.../progress` | projects | JWT |
| `POST /projects/{projectId}/plans`, `GET .../plans/{planId}`, `POST .../approve` | planner | JWT |
| `GET /w/{projectId}`, `GET /w/{projectId}/status` | wake-link | public |

The API is throttled to 20 requests/s (burst 40) because the wake routes are public.

## Deploy (Krisha, needs AWS)

One-time setup: Node 22, AWS CLI v2 logged in (`aws sts get-caller-identity` works), then from
`infra/`:

```bash
npx cdk bootstrap aws://<account-id>/ap-south-1
```

### 1. Cost alerts (do this first)

```bash
npx cdk deploy AntraalBudgets -c budgetEmail=<your email>
```

Budget emails need no confirmation. If CloudFormation refuses the budget in this region,
create the same thing in the console instead (Billing → Budgets, $5 monthly, alerts at $1 and $5).

### 2. Backend

First deploy only, with your email for the dashboard login:

```bash
npx cdk deploy AntraalCore -c adminEmail=<your email> --outputs-file cdk-outputs.json
```

Cognito emails you a temporary password; the dashboard asks for a new one at first sign-in.
**Pass `adminEmail` only this first time.** Later deploys leave it out (the user is kept);
passing it again tries to create the same user and the deploy fails.

Later deploys:

```bash
npm run deploy:core
```

### 3. Dashboard

```bash
npm run build:dashboard
```
```bash
npx cdk deploy AntraalWeb
```

`build:dashboard` reads `cdk-outputs.json` and builds `packages/web` with `VITE_API_URL`,
`VITE_COGNITO_USER_POOL_ID` and `VITE_COGNITO_CLIENT_ID`. Open the `DashboardUrl` output.

After the first time, all three steps are one command: `npm run deploy:all`.

### 4. Check it

```bash
curl -i <ApiUrl>projects
```

should answer **401** (the authorizer works), and

```bash
curl -i <ApiUrl>w/does-not-exist
```

should answer **404** with the wake page HTML (the public route works). Then sign in to the
dashboard, run discovery on stack `AntraalDemo`, and create the demo project.

### 4b. First sleep: demo project only (safety rule 8)

The first real terminate/delete/release happens here, so only approve a plan for the demo
project (`AntraalDemo`), never anything else in the account. Before approving, add a note on
the guestbook so you can check the data comes back after the wake.

1. Plan sleep, read every action, Approve.
2. Watch it in the Step Functions console (`antraal-sleep-project`). The AMI usually takes a
   few minutes.
3. Afterwards: the instance is terminated, the leftover volume deleted, the Elastic IP
   released; the AMI and snapshot exist and are tagged `antraal:plan=<planId>`. The project
   shows `sleeping` and the audit log has every step.

### 5. Tell Urja

Copy `ApiUrl`, `UserPoolId`, `UserPoolClientId` and `DashboardUrl` into
"Deployed values" in `docs/sync/krisha.md`. `cdk-outputs.json` itself is gitignored.

## Tests

`npm test` at the repo root synthesizes all three stacks (esbuild bundles the real handlers) and
checks: every contract route wired with the right auth, the JWT issuer/audience, throttling,
least-privilege IAM per function, destructive EC2 actions only on the sleep step Lambda (and
always with the `antraal:system` Deny), table/bucket/Cognito settings, the `antraal:system` tag
on everything, SPA fallback and the budget alerts.

`test/sleep-workflow.test.ts` runs the synthesized SleepProject definition locally with
[aws-local-stepfunctions](https://github.com/nibble-4bits/aws-local-stepfunctions) against the
real step code and a fake EC2: a full sleep, a failed AMI, a step that keeps crashing, a crash
outside the steps (Fail safe) and an unapproved plan. It does not replace a run on AWS.

## Cost

Everything here is pay-per-use and near ₹0 at hackathon volume: Lambda, HTTP API, DynamoDB
on-demand, S3, CloudFront, Cognito Lite (free up to 10,000 users a month), CloudWatch Logs
(kept 2 weeks). No NAT Gateway, no load balancer, nothing that bills by the hour.

Step Functions Standard bills per state transition, with a monthly free tier. One sleep is
about 20 transitions plus 3 for every 30 s spent waiting on an AMI or snapshot. What a sleeping
project costs is its AMI and snapshots (EBS snapshot storage); the plan shows that estimate.

## Cleanup

```bash
npx cdk destroy AntraalWeb AntraalCore AntraalBudgets
```

AMIs and snapshots made by SleepProject are not part of any stack. When a slept project is no
longer needed, deregister its AMI and delete its snapshots (tag `antraal:plan`).

The table `antraal` and the manifests bucket are **kept** on purpose: they hold what is needed
to wake projects that are still asleep. Wake or give up on those projects first, then delete
the table and empty and delete the bucket (all versions) by hand. The rest of the list is in
`docs/ACTION_PLAN.md` §6.
