# Sync — Urja (no AWS tasks)

Owns: `packages/core/`, `packages/functions/` (discovery, planner, projects, wake-link handlers), `packages/web/`, `docs/`.
See `docs/ACTION_PLAN.md` §3–§4.

## Done
- Dec 17: repo created with CLAUDE.md, action plan, sync files, LICENSE, .gitignore.

## Changed in shared code
- Nothing yet.

## Need from Krisha
- After `AntraalCore` deploy: API base URL, Cognito user pool ID + app client ID (write them in `docs/sync/krisha.md`).
- Any real AWS responses that differ from what the mocks assume.

## Next
- npm workspaces scaffold (TypeScript, Vitest).
- `packages/core` types + DynamoDB key helpers (the contract), PR to `main`.
