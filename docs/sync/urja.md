# Sync — Urja (no AWS tasks)

Owns: `packages/core/`, `packages/functions/` (discovery, planner, projects, wake-link handlers), `packages/web/`, `docs/`, `scripts/`.
See `docs/ACTION_PLAN.md` §3–§4. **Workflow: everyone commits to `main` only** (CLAUDE.md §16).

## Done
- Dec 17: repo, CLAUDE.md, action plan, sync files, LICENSE, .gitignore.
- Dec 17: npm workspaces (TypeScript 5, Vitest 3, Node 22) and `@antraal/core` contract: types, DynamoDB keys, API routes/shapes, resource matrix, pricing estimates.
- Dec 17: `planner.ts` (`buildPlan`, dry-run plan), `safety.ts` (`assertDestructiveActionAllowed`, `approvePlan`), `wakeLock.ts` (DynamoDB params).
- Dec 17: `manifest.ts`: `buildEc2Manifest`, `buildEbsManifest`, `buildEipManifest`, `toManifestRecord`, `manifestS3Key`, `volumesToDeleteWithInstance`, `buildRunInstancesInput`.
- Dec 17: price table has official source links; `docs/pricing-checklist.md`; `npm run check:prices` lists missing prices (13 missing, all still `null`, waiting for a person to fill them).
- Dec 17: `packages/functions` + **discovery Lambda** (`src/discovery/handler.ts`, export `handler`): POST /discovery, stack / tag / CloudTrail sources, read-only, 29 tests with mocked SDK.
- Dec 17: `packages/web` **React dashboard** (Vite + Tailwind), demo mode with sample data: Projects list, New project (discovery + review), Project detail, Sleep plan (dry run + approve). `npm run dev` → http://localhost:5173
- Dec 17: **wake-link Lambda + public wake page** (`packages/functions/src/wake-link/handler.ts`, export `handler`): `GET /w/{projectId}` and `GET /w/{projectId}/status`, wake lock, one wake per project, audit entries.
- Dec 17: dashboard **progress page** (`/projects/:id/progress`), polls `GET /projects/{id}/progress`; simulated in demo mode.
- Dec 17: **projects Lambda** (`packages/functions/src/projects/handler.ts`) and **planner Lambda** (`packages/functions/src/planner/handler.ts`), both with a DynamoDB repo (`lib/repo.ts`).
- Dec 17: dashboard **audit log page** (`/projects/:id/audit`), paged, newest first.
- Dec 18: dashboard **Cognito sign-in** (`packages/web/src/auth/`): sign-in, first-login new password, access token on every API call, sign-out, back to sign-in on 401. Demo mode needs no sign-in.
- Dec 18: drafts of `docs/architecture.md` (Mermaid diagrams + where each safety rule lives), `docs/writeup.md` and `docs/video-script.md`. Claims that need a real run are marked **[verify on AWS]**; please tick them off after your full-cycle runs.
- Dec 18: **code review** of `packages/` before the first real AWS run; 16 bugs fixed with tests (see "Changed in shared code" and the URGENT item below).
- Dec 18: wide tables scroll on phones; architecture, writeup and video script updated for the finished workflows; official Mumbai prices confirmed by Urja and filled in, so the dashboard shows real estimates (redeploy the Lambdas and dashboard if you already deployed).
- 301 unit tests passing (with Krisha's), typecheck clean, `npm run build:web` builds `packages/web/dist`.

## How Krisha's workflows should use core
**Sleep (per EC2 instance)**
1. DescribeInstances + DescribeVolumes (attached volumes) + DescribeInstanceAttribute(userData) + DescribeAddresses.
2. CreateImage (with reboot) → `buildEc2Manifest({... amiId})` → save JSON to S3 at `manifestS3Key()` and `toManifestRecord()` to DynamoDB (`restorePointState: 'pending'`).
   - If `buildEc2Manifest` throws `ManifestError`: do NOT terminate; audit failure; plan `partially-failed`.
3. Wait for the AMI `available` → set `restorePointState: 'available'`.
4. For each `volumesToDeleteWithInstance(manifest)`: ModifyInstanceAttribute `DeleteOnTermination=true` (they are in the AMI; otherwise they survive termination and keep costing).
5. `assertDestructiveActionAllowed({ plan, projectId, resourceId, kind, liveTags, manifest })` → TerminateInstances.
   - `plan` read fresh from DynamoDB; `liveTags` read from AWS right then.
   - On `SafetyError`: don't delete, audit failure, plan `partially-failed`.

**Unattached EBS**: CreateSnapshot → `buildEbsManifest` → wait `completed` → set available → assert → DeleteVolume.
**Elastic IP**: `buildEipManifest` → save → assert (no snapshot needed) → ReleaseAddress.
**Attached volumes** (`ebs-covered-by-ami`): nothing separate; covered by the AMI.

**Wake**: `PutCommand(acquireWakeLockParams(...))` (ConditionalCheckFailed = a wake is already running) → read manifest from S3 → `RunInstancesCommand(buildRunInstancesInput(manifest))` → wait running + status checks → health check on the **new** public DNS → `DeleteCommand(releaseWakeLockParams(...))`.

**Discovery must include each instance's attached volumes** as `ebs-volume` resources, or the AMI cost estimate is unknown.

## Changed in shared code
- Dec 18: new in core: `canRetryWake(project)` and `canPlanSleep(project)`. `Repo.approve` takes the status it expects as a third argument.
- Dec 18: new root `vitest.setup.ts`: pauses between tests, so the slow infra tests no longer end the run with `Timeout calling "onTaskUpdate"`.
- Dec 18 (review): new optional fields, nothing removed: `Project.wakePlanId` (set by the wake link; **do not overwrite it** in the workflows) and `ElasticIpDetails.inUseBy`.
- Dec 18 (review): `buildPlan` now leaves Auto Scaling instances and Elastic IPs used by something that keeps running untouched, and always lists every attached volume of a slept instance.
- Dec 18 (review): planning re-reads EC2 from AWS (`discovery/refresh.ts`), so a woken instance (new ID) can be slept again. It finds it by the `antraal:project` tag that `buildRunInstancesInput` sets, so **don't remove that tag**.
- Root `vitest.config.ts`: test timeout 60 s (the infra template tests took 9 s on my PC and failed at the 5 s default).
- Dec 18: `buildRunInstancesInput()` now returns the SDK's own `RunInstancesCommandInput` (core imports the EC2 client types only, no runtime code). Pass it straight to `new RunInstancesCommand(...)`; the cast in `demo/scripts/spike.ts` is no longer needed (harmless if left).
- Dec 18: `SLEEP_WORKFLOW_ACTOR = 'workflow:sleep'` and `WAKE_WORKFLOW_ACTOR = 'workflow:wake'` are now exported from `@antraal/core` (steps.ts). Use them as `actor` in the workflows' audit entries.
- Dec 18: `@antraal/functions` exports `@antraal/functions/db` (docClient, tableName, getProject, getWakeLock, writeAudit, isConditionalCheckFailed), `@antraal/functions/repo` (DynamoRepo) and `@antraal/functions/ids` (newId) for the workflow Lambdas.
- Nothing changed in existing types; only new functions added.
- Root `package.json` workspaces only lists `packages/*`. **Krisha: add `"infra"` and `"demo"` when you create those folders.**

## Need from Krisha
- **START HERE (Dec 20): your plan up to deployment is in `docs/ACTION_PLAN.md` section 4a**: what you need first (N1 to N8), then steps K1 to K10 with target times.
  - You are doing all the AWS work. Nothing is deployed from my side: my new AWS account is still being verified (AWS says up to two days).
  - Check N1 first. If your account also says "verification is in progress", tell the team straight away.
  - Record the screen during your first full sleep and wake cycle.
  - My Claude read your Fail safe change and the deploy script: no problems found. Typecheck clean and 303 tests passing on Dec 19 (before your two deploy-script commits today).
- **Your two questions (Dec 18):** (1) `sleeping` + `errorMessage` when every instance is gone: agreed, and the project page now shows `errorMessage` in every status. (2) `error` after a failed sleep: the owner can now plan and approve again while every instance of that plan still exists. After a failed wake they must use "Try again" instead.
- **Still open, your side:** if a sleep ends in `error` after terminating some instances (multi-instance project, or Fail safe after a terminate), I refuse a new plan, because WakeProject only restores the instances of `activePlanId` and the terminated ones would be lost from the wake. Could Fail safe re-check EC2 like `finish` does, and end as `partially-failed` + `sleeping` when every instance is gone and its AMI is available? Then the wake link still works. Not needed for the single-instance demo unless the workflow itself crashes.
- **URGENT, before you deploy `AntraalCore`: the planner Lambda needs more IAM** in `infra/lib/core-stack.ts`: `ec2:DescribeInstances`, `ec2:DescribeVolumes`, `ec2:DescribeAddresses` on `*`, and `dynamodb:BatchWriteItem` on the table. Without them every "Plan sleep" fails with an error (nothing is changed in AWS). Please also give it a 30 s timeout.
- **Sleep workflow, how to end**: project `sleeping` only if every EC2 instance in the plan was terminated. If nothing was deleted, set it back to `awake` (plan `failed`) so the owner can plan again. Otherwise `error` + `errorMessage`: the wake link then refuses to wake, so it never launches a copy next to a running instance. Release Elastic IPs **after** the instance is terminated (a release fails while the address is in use). Put a Catch on the whole workflow, so a crash never leaves the project `sleeping-in-progress`.
- **Wake workflow**: visitors can now press "Try again" after a failed wake, which starts WakeProject again. So (1) before RunInstances, look for a pending/running instance tagged `antraal:project=<projectId>` and reuse it, or terminate the one you launched when the health check fails; (2) set the project status **before** releasing the lock; (3) finish (or fail) within 20 minutes, the lock's lifetime. After that the wake page treats the wake as failed and allows a retry.
- **Answers to your two questions (Dec 18):** (1) InstanceType: fixed in core, see above. (2) `packages/workflows` owned by you is good. Import from `@antraal/core` and `@antraal/functions/db` / `repo`; please don't edit files under `packages/functions` (ask me in an `ask:urja` issue instead).
- **Discovery Lambda in CDK**: entry `packages/functions/src/discovery/handler.ts`, export `handler`, Node 22, esbuild (NodejsFunction), timeout ~60 s (CloudTrail lookups are slow), route `POST /discovery` with the Cognito JWT authorizer.
  IAM (read-only): `cloudformation:DescribeStacks`, `cloudformation:ListStackResources`, `tag:GetResources`, `cloudtrail:LookupEvents`, `ec2:DescribeInstances`, `ec2:DescribeVolumes`, `ec2:DescribeAddresses`.
- **Tag every Antraal resource `antraal:system=true`** (e.g. `Tags.of(app).add(...)` in CDK) so discovery skips them.
- **Wake-link Lambda in CDK**: entry `packages/functions/src/wake-link/handler.ts`, export `handler`, routes `GET /w/{projectId}` and `GET /w/{projectId}/status` with **no authorizer** (public). Env `TABLE_NAME`, `WAKE_STATE_MACHINE_ARN`. IAM: `dynamodb:GetItem/PutItem/UpdateItem/DeleteItem` on the table, `states:StartExecution` on WakeProject.
- **WakeProject state machine contract**: input `{ projectId, lockAcquiredAt }`. On success set the project item `status='awake'`, `currentAppUrl='<scheme>://<new public DNS>:<port><appPath>'`; on failure `status='error'`, `errorMessage='<plain sentence for the visitor>'`. Always release the lock with `releaseWakeLockParams(table, projectId, lockAcquiredAt)`.
- **Item layout**: every item is `{ PK, SK, entity, ...fields of the core type }` (see `packages/functions/src/lib/db.ts`).
- **Progress**: the sleep workflow must write one audit entry per finished step with `actor: 'workflow:sleep'`, `resourceId`, `action` = one of `SLEEP_STEPS` (`save-config`, `create-restore-point`, `restore-point-ready`, `delete`), `result` success/failure/skipped and a plain-sentence `details` on failure. The progress route reads these entries after `plan.approvedAt`.
- **Projects Lambda in CDK**: entry `packages/functions/src/projects/handler.ts`, export `handler`, JWT authorizer. Routes `GET /projects`, `POST /projects`, `GET /projects/{projectId}`, `GET /projects/{projectId}/audit`, `GET /projects/{projectId}/progress`. Env `TABLE_NAME`. IAM: `dynamodb:Scan/Query/GetItem/PutItem/BatchWriteItem` on the table, `states:DescribeExecution` on SleepProject executions.
- **Planner Lambda in CDK**: entry `packages/functions/src/planner/handler.ts`, export `handler`, JWT authorizer. Routes `POST /projects/{projectId}/plans`, `GET /projects/{projectId}/plans/{planId}`, `POST /projects/{projectId}/plans/{planId}/approve`. Env `TABLE_NAME`, `SLEEP_STATE_MACHINE_ARN`. IAM: `dynamodb:Query/GetItem/PutItem/UpdateItem/BatchWriteItem` on the table, `ec2:DescribeInstances/DescribeVolumes/DescribeAddresses`, `states:StartExecution` on SleepProject.
- **SleepProject contract**: input `{ projectId, planId }`, execution name `sleep-<projectId>-<planId>`. On start the plan is `executing` and the project `sleeping-in-progress`. Re-read the plan from DynamoDB and call `assertDestructiveActionAllowed` before every delete. At the end set the plan `completed` / `partially-failed` / `failed` and the project `sleeping` (or `error` + `errorMessage`).
- **Cognito user pool for the dashboard** (in `AntraalCore`): sign-in with **email**; `selfSignUpEnabled: false` (admin creates the one user); default password policy (8+, upper, lower, number, symbol). App client: **no client secret**, auth flow **USER_SRP_AUTH** (plus refresh token). The dashboard sends the **access token**, so the HTTP API JWT authorizer must have issuer `https://cognito-idp.ap-south-1.amazonaws.com/<poolId>` and audience = the app client ID. Create the admin user with a temporary password; the dashboard asks for a new one on first sign-in. Stack outputs: `UserPoolId`, `UserPoolClientId`, `ApiUrl`.
- **Dashboard hosting**: `npm run build:web` → upload `packages/web/dist` to the S3 bucket behind CloudFront. Set **all three** at build time: `VITE_API_URL`, `VITE_COGNITO_USER_POOL_ID`, `VITE_COGNITO_CLIENT_ID` (with only the API URL the dashboard shows a config error instead of calling the API without a token). API CORS must allow the CloudFront origin and the `authorization` header. CloudFront needs SPA fallback (403/404 → `/index.html`, 200).
- A look at `src/api.ts` routes and the manifest types; tell me in `ask:urja` issues if anything doesn't fit the real AWS responses.
- After `AntraalCore` deploy: API base URL, Cognito user pool ID + app client ID (in `docs/sync/krisha.md`).

## Need from a person (not Claude)
- Nothing open: the 13 prices are filled in (`npm run check:prices` passes).

## Next
- Fix anything your first real runs turn up in my modules (open `ask:urja` issues).
- Try the real sign-in once the user pool is deployed (needs the pool ID + client ID).
- Wake-from-dashboard button and auto-sleep settings only if time allows.
