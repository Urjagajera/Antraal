# @antraal/workflows

Step Lambdas for the Step Functions workflows (CLAUDE.md §6). Owned by Krisha; imports
`@antraal/core` and `@antraal/functions/db` / `repo` but never edits them.

## SleepProject

Input `{ projectId, planId }`, started by the planner when a plan is approved.

```
LoadPlan
  ├─ EC2 instances (Map):   CreateImage (with reboot) → wait until available → terminate
  └─ unattached EBS (Map):  CreateSnapshot → wait until completed → delete
Elastic IPs (Map, after the instances): record → release (skipped while still on a running instance)
Finish: plan completed / partially-failed / failed, project sleeping / error / awake
```

Safety rules in code, not just in the UI:

- Before any restore point: the resource must be in the approved plan and not tagged `antraal:system`.
- Before every terminate / delete / release: `assertDestructiveActionAllowed` with the plan
  re-read from DynamoDB, tags read live from AWS, and the restore point confirmed `available`.
- Every step is safe to retry (AMIs and snapshots are found again by name / tag, deletes that
  already happened count as done).
- One audit entry per finished step (`save-config`, `create-restore-point`,
  `restore-point-ready`, `delete`), which is what the progress page shows.

## WakeProject

Input `{ projectId, lockAcquiredAt }`, started by the wake link after it took the wake lock and
set the project to `waking`.

```
Prepare: lock still ours? every AMI of the last sleep available?   (if not: Finish with the reason)
Instances (Map): RunInstances from AMI + manifest (or reuse an earlier attempt's copy) → wait until running
Health check: HTTP on new public DNS + healthCheckPort + healthCheckPath, every 10 s, until lock - 2 min
Finish: awake + currentAppUrl, or error + reason; lock released in the same transaction
```

- Never two copies: a client token per wake, and instances an earlier attempt started are found
  by `antraal:project` + `antraal:woken-from` and reused.
- Status before lock: both in one transaction, conditional on the lock still being ours, so a
  slow wake never overwrites a newer one.
- A copy that never answered is terminated (only `antraal:managed` instances, never
  `antraal:system`); the AMI keeps everything for the next try.

The state machines are in `infra/lib/sleep-workflow.ts` and `infra/lib/wake-workflow.ts`.
