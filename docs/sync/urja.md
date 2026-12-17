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
- 120 unit tests passing, typecheck clean, `npm run build:web` builds `packages/web/dist`.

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
- Nothing changed in existing types; only new functions added.
- Root `package.json` workspaces only lists `packages/*`. **Krisha: add `"infra"` and `"demo"` when you create those folders.**

## Need from Krisha
- **Discovery Lambda in CDK**: entry `packages/functions/src/discovery/handler.ts`, export `handler`, Node 22, esbuild (NodejsFunction), timeout ~60 s (CloudTrail lookups are slow), route `POST /discovery` with the Cognito JWT authorizer.
  IAM (read-only): `cloudformation:DescribeStacks`, `cloudformation:ListStackResources`, `tag:GetResources`, `cloudtrail:LookupEvents`, `ec2:DescribeInstances`, `ec2:DescribeVolumes`, `ec2:DescribeAddresses`.
- **Tag every Antraal resource `antraal:system=true`** (e.g. `Tags.of(app).add(...)` in CDK) so discovery skips them.
- **Wake-link Lambda in CDK**: entry `packages/functions/src/wake-link/handler.ts`, export `handler`, routes `GET /w/{projectId}` and `GET /w/{projectId}/status` with **no authorizer** (public). Env `TABLE_NAME`, `WAKE_STATE_MACHINE_ARN`. IAM: `dynamodb:GetItem/PutItem/UpdateItem/DeleteItem` on the table, `states:StartExecution` on WakeProject.
- **WakeProject state machine contract**: input `{ projectId, lockAcquiredAt }`. On success set the project item `status='awake'`, `currentAppUrl='<scheme>://<new public DNS>:<port><appPath>'`; on failure `status='error'`, `errorMessage='<plain sentence for the visitor>'`. Always release the lock with `releaseWakeLockParams(table, projectId, lockAcquiredAt)`.
- **Item layout**: every item is `{ PK, SK, entity, ...fields of the core type }` (see `packages/functions/src/lib/db.ts`).
- **Progress**: the sleep workflow must write one audit entry per finished step with `actor: 'workflow:sleep'`, `resourceId`, `action` = one of `SLEEP_STEPS` (`save-config`, `create-restore-point`, `restore-point-ready`, `delete`), `result` success/failure/skipped and a plain-sentence `details` on failure. The progress route reads these entries after `plan.approvedAt`.
- **Projects Lambda in CDK**: entry `packages/functions/src/projects/handler.ts`, export `handler`, JWT authorizer. Routes `GET /projects`, `POST /projects`, `GET /projects/{projectId}`, `GET /projects/{projectId}/audit`, `GET /projects/{projectId}/progress`. Env `TABLE_NAME`. IAM: `dynamodb:Scan/Query/GetItem/PutItem/BatchWriteItem` on the table, `states:DescribeExecution` on SleepProject executions.
- **Planner Lambda in CDK**: entry `packages/functions/src/planner/handler.ts`, export `handler`, JWT authorizer. Routes `POST /projects/{projectId}/plans`, `GET /projects/{projectId}/plans/{planId}`, `POST /projects/{projectId}/plans/{planId}/approve`. Env `TABLE_NAME`, `SLEEP_STATE_MACHINE_ARN`. IAM: `dynamodb:Query/GetItem/PutItem/UpdateItem` on the table, `states:StartExecution` on SleepProject.
- **SleepProject contract**: input `{ projectId, planId }`, execution name `sleep-<projectId>-<planId>`. On start the plan is `executing` and the project `sleeping-in-progress`. Re-read the plan from DynamoDB and call `assertDestructiveActionAllowed` before every delete. At the end set the plan `completed` / `partially-failed` / `failed` and the project `sleeping` (or `error` + `errorMessage`).
- **Dashboard hosting**: `npm run build:web` → upload `packages/web/dist` to the S3 bucket behind CloudFront; set `VITE_API_URL` to the API base URL at build time. CloudFront needs SPA fallback (403/404 → `/index.html`, 200).
- A look at `src/api.ts` routes and the manifest types; tell me in `ask:urja` issues if anything doesn't fit the real AWS responses.
- After `AntraalCore` deploy: API base URL, Cognito user pool ID + app client ID (in `docs/sync/krisha.md`).

## Need from a person (not Claude)
- Fill the 13 prices in `packages/core/pricing/ap-south-1.json` using `docs/pricing-checklist.md`, then `npm run check:prices`.

## Next
- Dashboard: Cognito sign-in once the user pool exists (need the pool ID + client ID).
- Wake-from-dashboard button and auto-sleep settings only if time allows.
