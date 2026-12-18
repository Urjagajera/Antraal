# infra: the CDK app that deploys Antraal

Everything Antraal itself needs, in `ap-south-1`. Every resource is tagged
`antraal:system=true`, so Antraal's own discovery skips it and no workflow ever touches it
(safety rule 4).

| Stack | What's in it |
|---|---|
| `AntraalCore` | DynamoDB table `antraal`, S3 bucket for manifests, Cognito user pool (one admin, Lite plan), HTTP API with the discovery / projects / planner / wake-link Lambdas from `packages/functions`. |
| `AntraalWeb` | Private S3 bucket + CloudFront (OAC, SPA fallback) for the dashboard build. No references to `AntraalCore`. |
| `AntraalBudgets` | One monthly AWS Budget: email at $1 and $5 actual spend, and when the month is forecast over $5. Only created when you pass `budgetEmail`. |

**Not here yet:** the SleepProject / WakeProject Step Functions workflows. Until they land,
"Approve" in the dashboard answers *"The sleep workflow is not configured"* and the wake page
shows *"Could not start waking up"*. Both happen before anything is changed.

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

### 5. Tell Urja

Copy `ApiUrl`, `UserPoolId`, `UserPoolClientId` and `DashboardUrl` into
"Deployed values" in `docs/sync/krisha.md`. `cdk-outputs.json` itself is gitignored.

## Tests

`npm test` at the repo root synthesizes all three stacks (esbuild bundles the real handlers) and
checks: every contract route wired with the right auth, the JWT issuer/audience, throttling,
least-privilege IAM per function, no destructive or wildcard IAM actions in `AntraalCore`,
table/bucket/Cognito settings, the `antraal:system` tag on everything, SPA fallback and the
budget alerts.

## Cost

Everything here is pay-per-use and near ₹0 at hackathon volume: Lambda, HTTP API, DynamoDB
on-demand, S3, CloudFront, Cognito Lite (free up to 10,000 users a month), CloudWatch Logs
(kept 2 weeks). No NAT Gateway, no load balancer, nothing that bills by the hour.

## Cleanup

```bash
npx cdk destroy AntraalWeb AntraalCore AntraalBudgets
```

The table `antraal` and the manifests bucket are **kept** on purpose: they hold what is needed
to wake projects that are still asleep. Wake or give up on those projects first, then delete
the table and empty and delete the bucket (all versions) by hand. The rest of the list is in
`docs/ACTION_PLAN.md` §6.
