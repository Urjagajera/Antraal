# Sync — Urja (no AWS tasks)

Owns: `packages/core/`, `packages/functions/` (discovery, planner, projects, wake-link handlers), `packages/web/`, `docs/`.
See `docs/ACTION_PLAN.md` §3–§4.

## Done
- Dec 17: repo created with CLAUDE.md, action plan, sync files, LICENSE, .gitignore.
- Dec 17: npm workspaces scaffold (TypeScript 5, Vitest 3, Node 22) and `@antraal/core` on branch `feat/core`:
  - `src/types.ts`: Project, Resource (+ per-type details), Plan / PlanAction, Ec2/Ebs/Eip/Rds manifests, ManifestRecord, AuditEntry, WakeLock
  - `src/keys.ts`: DynamoDB single-table keys + `parseSk`
  - `src/api.ts`: HTTP routes and request/response shapes (dashboard + public wake routes)
  - `src/resources.ts`: CLAUDE.md §4 matrix, `isSystemResource` (antraal:system), `tagsToMap`
  - `src/pricing.ts` + `pricing/ap-south-1.json`: cost estimates; all prices still `null` (never guessed)
  - `src/constants.ts`: region, tag keys, wake-lock duration (20 min)
  - 19 unit tests passing (`npm test`), `npm run typecheck` clean

## Changed in shared code
- **New contract in `packages/core`. Krisha: please review the PR from `feat/core`**, especially:
  - `API_ROUTES` in `src/api.ts` (you wire these in API Gateway)
  - `Ec2Manifest` / `EbsManifest` / `EipManifest` (your sleep/wake workflows fill and read them)
  - `WakeLock.expiresAt` (epoch seconds) is what decides lock ownership; `ttl` is cleanup only
- Root `package.json` workspaces only lists `packages/*`. **Krisha: add `"infra"` and `"demo"` to `workspaces` when you create those folders.**
- `@antraal/core` exports TypeScript source directly (no build step); esbuild and Vite bundle it.

## Need from Krisha
- Review + approve the `feat/core` PR.
- After `AntraalCore` deploy: API base URL, Cognito user pool ID + app client ID (write them in `docs/sync/krisha.md`).
- Any real AWS responses that differ from what the types assume.

## Next
- Dec 18 AM: plan builder, manifest builder (from DescribeInstances output), safety checks (plan membership, system-resource exclusion, restore-point-before-delete), wake-lock condition helpers, all with tests.
- Fill the pricing table from official AWS pricing pages (needs no AWS account).
