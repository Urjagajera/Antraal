# Antraal architecture

Everything runs in **one AWS account, region ap-south-1 (Mumbai)**, the same account it manages (no cross-account keys).
Every Antraal resource is tagged `antraal:system=true` and is never discovered or touched by Antraal itself.

> Status (Dec 18): code for the parts marked ✅ is written and unit-tested with a mocked AWS SDK.
> The two workflows also run offline in tests, from the real state machine definitions against a fake EC2.
> Nothing is deployed yet. **[verify on AWS]** before the video.

## The whole system

```mermaid
flowchart LR
  admin([Project owner]) -->|signs in| cog[Cognito<br/>one admin user]
  admin --> cf[CloudFront + S3<br/>React dashboard ✅]
  visitor([Recruiter / visitor]) -->|opens wake link| api

  cf -->|JWT| api[API Gateway<br/>HTTP API]
  api --> disc[discovery λ ✅]
  api --> proj[projects λ ✅]
  api --> plan[planner λ ✅]
  api -->|public, no login| wake[wake-link λ ✅<br/>serves the wake page]

  disc -->|read only| aws[(CloudFormation · Tagging API<br/>CloudTrail · EC2 Describe*)]
  proj --> ddb[(DynamoDB<br/>single table 'antraal')]
  plan --> ddb
  plan -->|read only: live state| ec2
  wake --> ddb
  plan -->|StartExecution| sleep[Step Functions<br/>SleepProject ✅]
  wake -->|StartExecution<br/>after taking the wake lock| wakesf[Step Functions<br/>WakeProject ✅]

  sleep --> ec2[(EC2 · EBS · Elastic IP)]
  wakesf --> ec2
  sleep --> s3[(S3<br/>manifests)]
  wakesf --> s3
  sleep --> ddb
  wakesf --> ddb
```

## Sleep: what happens after Approve

```mermaid
sequenceDiagram
  participant U as Owner (dashboard)
  participant P as planner λ
  participant D as DynamoDB
  participant S as SleepProject (Step Functions)
  participant E as EC2

  U->>P: POST /plans (dry run)
  P->>E: Describe* (what exists right now, also after a wake)
  P->>D: save draft plan (nothing changed in AWS)
  U->>P: POST /plans/{id}/approve
  P->>D: one transaction: plan draft→approved, project awake→going to sleep
  P->>S: StartExecution {projectId, planId}
  loop each resource in the approved plan
    S->>E: save config (manifest → S3 + DynamoDB)
    S->>E: CreateImage (with reboot) / CreateSnapshot
    S->>E: wait until the restore point is "available"
    S->>S: safety check: in approved plan? not antraal:system? restore point ready?
    S->>E: Terminate / DeleteVolume / ReleaseAddress
    S->>D: audit entry per step (shown live on the progress page)
  end
  S->>D: project → asleep (or awake if nothing was deleted, or error if an instance may still run)
```

## Wake: what a visitor sees

```mermaid
sequenceDiagram
  participant V as Visitor
  participant W as wake-link λ
  participant D as DynamoDB
  participant K as WakeProject (Step Functions)
  participant E as EC2

  V->>W: GET /w/{projectId}
  alt project awake
    W-->>V: 302 redirect to the live app
  else asleep
    W->>D: conditional write: take the wake lock (only one wake at a time)
    W->>K: StartExecution
    W-->>V: "Waking up… about 3 minutes" page
    loop every 4 s
      V->>W: GET /w/{projectId}/status
    end
    K->>E: RunInstances from the AMI with the saved config
    K->>E: wait until running with a public address
    K->>E: HTTP health check on the NEW public DNS
    K->>D: project → awake, new app URL, release lock
    W-->>V: page redirects to the app
    Note over V,K: If it fails, the page shows why and "Try again" starts one new wake
  end
```

## Safety rules, and where they live in code

| Rule (CLAUDE.md §5) | Where |
|---|---|
| Dry run by default | `planner` λ builds a `draft` plan; nothing runs until `approve` |
| Restore point before delete | `assertRestorePointReady` in `packages/core/src/safety.ts` |
| Only touch the approved plan | `assertInApprovedPlan`, checked before every destructive call |
| Never touch Antraal itself | discovery drops `antraal:system`; `assertNotSystemResource`; re-checked at approval |
| Idempotent steps | fixed Step Functions execution names; conditional DynamoDB writes |
| Audit log | every handler and workflow step writes an `AUDIT#` item; dashboard audit page |
| One wake at a time | conditional-write wake lock (`packages/core/src/wakeLock.ts`), expiry checked in the condition, not by TTL |

## AWS services used

Lambda · API Gateway (HTTP API) · Step Functions · DynamoDB · EC2 (AMIs, EBS snapshots) · S3 · CloudFront · Cognito ·
CloudFormation and Resource Groups Tagging API (discovery) · CloudTrail event history (discovery by time window) · CloudWatch Logs · AWS Budgets.
