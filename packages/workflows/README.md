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

Work in progress: the steps and the state machine land in the next commits.
