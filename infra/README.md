# infra: the CDK app that deploys Antraal

Everything Antraal itself needs, in `ap-south-1`. Every resource is tagged
`antraal:system=true`, so Antraal's own discovery skips it and no workflow ever touches it
(safety rule 4).

| Stack | What's in it |
|---|---|
| `AntraalCore` | DynamoDB table `antraal`, S3 bucket for manifests, Cognito user pool (one admin, Lite plan), HTTP API with the discovery / projects / planner / wake-link Lambdas from `packages/functions`, and the SleepProject / WakeProject workflows (`lib/sleep-workflow.ts`, `lib/wake-workflow.ts`, steps in `packages/workflows`). |
| `AntraalWeb` | Private S3 bucket + CloudFront (OAC, SPA fallback) for the dashboard build. No references to `AntraalCore`. |
| `AntraalBudgets` | One monthly AWS Budget: email at $1 and $5 actual spend, and when the month is forecast over $5. Only created when you pass `budgetEmail`. |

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
anything else, so a crash never leaves a project stuck in `sleeping-in-progress`. Like Finish, it
asks EC2 first: if every server in the plan is already gone and has a ready AMI, the project ends
`sleeping` (plan `partially-failed`) so its wake link keeps working; otherwise it ends `error`.

IAM: only this Lambda may terminate/delete/release, only in `ap-south-1`, and an explicit Deny
blocks every such call on anything tagged `antraal:system=true`.

## WakeProject (state machine `antraal-wake-project`)

Started by the wake link with `{ projectId, lockAcquiredAt }`, after it took the wake lock and set
the project to `waking`:

1. **Prepare**: still our lock, and every instance of the last sleep has an AMI that is
   `available`. Otherwise nothing is started and Finish records why.
2. **Each instance**: `RunInstances` from its AMI with the saved config (subnet, security groups,
   instance profile, user data, tags + `antraal:woken-from=<old id>`), then wait until
   `running`. A client token per wake stops a retry from launching twice, and a copy an earlier
   attempt left running is reused ("Try again").
3. **Health check**: HTTP on the new public DNS + `healthCheckPort` + `healthCheckPath` every
   10 s, until it answers 2xx/3xx or 2 minutes before the 20-minute lock expires.
4. **Finish**: in one DynamoDB transaction, status `awake` + `currentAppUrl` (or `error` + a
   plain sentence for the visitor) and the lock released, only if the lock is still ours.
   A copy that never answered is terminated; the AMI still holds everything.

Attached volumes come back from the AMI. Unattached volumes and Elastic IPs are not restored
(CLAUDE.md §4); the wake link redirects to the new address.

IAM: `RunInstances` only in `ap-south-1`, `iam:PassRole` only to EC2 (for the student's
instance profile), `TerminateInstances` only on instances tagged `antraal:managed=true` (copies
Antraal launched), and the same `antraal:system` Deny.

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

One-time setup: Node 22, AWS CLI v2 logged in (`aws sts get-caller-identity` works).

**Everything in one command** (steps 0–3 below plus the demo stack and the step 4 checks), from
the repo root:

```bash
node infra/scripts/deploy-everything.mjs --email <your email>
```

It bootstraps CDK, deploys AntraalBudgets, AntraalDemo, AntraalCore (admin user only the first
time), builds the dashboard, deploys AntraalWeb, checks the API answers 401 and 404, and prints
the values to pass on (no account ID in it). It only creates and updates, never deletes, so it is
safe to run again. `--skip-demo` leaves AntraalDemo alone; `--skip-budgets` skips the budget
stack (if CloudFormation refuses it, make the budget in the console as in step 1). The steps it runs, one by one:

### 0. CDK bootstrap

From `infra/`:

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

### 4c. First wake

1. Open the wake link (`WakeLinkBase` + project ID) in a private window, like a recruiter.
   The wake page says it is waking up.
2. Watch `antraal-wake-project` in the Step Functions console. Expect a few minutes: the
   instance boots, user data runs, then the health check passes.
3. The page redirects to the app on its new address, and the note you added before the sleep
   is still there. Open the link a few more times while it wakes: only one execution starts.

### 5. Tell Urja

Copy `ApiUrl`, `UserPoolId`, `UserPoolClientId` and `DashboardUrl` into
"Deployed values" in `docs/sync/krisha.md`. `cdk-outputs.json` itself is gitignored.

## Tests

`npm test` at the repo root synthesizes all three stacks (esbuild bundles the real handlers) and
checks: every contract route wired with the right auth, the JWT issuer/audience, throttling,
least-privilege IAM per function, EC2 changes only on the two workflow step Lambdas (always with
the `antraal:system` Deny; wake may only terminate `antraal:managed` copies),
table/bucket/Cognito settings, the `antraal:system` tag on everything, SPA fallback and the
budget alerts.

`test/sleep-workflow.test.ts` and `test/wake-workflow.test.ts` run the synthesized state machines
locally with [aws-local-stepfunctions](https://github.com/nibble-4bits/aws-local-stepfunctions)
against the real step code and a fake EC2. Sleep: a full sleep, a failed AMI, a crashing step,
Fail safe, an unapproved plan. Wake: a full wake, reuse after "Try again", an app that never
answers (copy stopped), an AMI not ready, a launch that crashed after starting an instance, a
newer wake taking over, Fail safe. They do not replace a run on AWS.

## Cost

Everything here is pay-per-use and near ₹0 at hackathon volume: Lambda, HTTP API, DynamoDB
on-demand, S3, CloudFront, Cognito Lite (free up to 10,000 users a month), CloudWatch Logs
(kept 2 weeks). No NAT Gateway, no load balancer, nothing that bills by the hour.

Step Functions Standard bills per state transition, with a monthly free tier. One sleep is
about 20 transitions plus 3 for every 30 s spent waiting on an AMI or snapshot; a wake about 15
plus 3 for every 10 s spent waiting on the instance or the app. What a sleeping project costs is
its AMI and snapshots (EBS snapshot storage); the plan shows that estimate.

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
