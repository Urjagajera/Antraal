# Sync — Urja (no AWS tasks)

Owns: `packages/core/`, `packages/functions/` (discovery, planner, projects, wake-link handlers), `packages/web/`, `docs/`, `scripts/`.
See `docs/ACTION_PLAN.md` §3–§4. **Workflow: everyone commits to `main` only** (CLAUDE.md §16).

## Done
- Dec 17: repo, CLAUDE.md, action plan, sync files, LICENSE, .gitignore.
- Dec 17: npm workspaces (TypeScript 5, Vitest 3, Node 22) and `@antraal/core` contract: types, DynamoDB keys, API routes/shapes, resource matrix, pricing estimates.
- Dec 17: `planner.ts` (`buildPlan`, dry-run plan), `safety.ts` (`assertDestructiveActionAllowed`, `approvePlan`), `wakeLock.ts` (DynamoDB params).
- Dec 17: `manifest.ts`: `buildEc2Manifest`, `buildEbsManifest`, `buildEipManifest`, `toManifestRecord`, `manifestS3Key`, `volumesToDeleteWithInstance`, `buildRunInstancesInput`.
- Dec 17: price table has official source links; `docs/pricing-checklist.md`; `npm run check:prices` lists missing prices (13 missing, all still `null`, waiting for a person to fill them).
- 62 unit tests passing, typecheck clean.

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
- A look at `src/api.ts` routes and the manifest types; tell me in `ask:urja` issues if anything doesn't fit the real AWS responses.
- After `AntraalCore` deploy: API base URL, Cognito user pool ID + app client ID (in `docs/sync/krisha.md`).

## Need from a person (not Claude)
- Fill the 13 prices in `packages/core/pricing/ap-south-1.json` using `docs/pricing-checklist.md`, then `npm run check:prices`.

## Next
- Discovery handler (`packages/functions`, mocked AWS SDK tests).
- React + Vite dashboard scaffold with a mock API.
