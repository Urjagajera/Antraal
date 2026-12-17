# Antraal — Project Brief for Claude Code

> **Antraal (अंतराल)** = "interval": the gap between two active periods.
> Tagline: *Your project rests in the gap, and comes back when someone visits.*

This file is the single source of truth for the project. Read it fully before writing any code.
If anything here is unclear or seems wrong, **ask before assuming**.
Then read `docs/ACTION_PLAN.md` (timeline, decisions D1–D10) and both files in `docs/sync/` (current status of each teammate).

---

## 1. Context

- Built for **Winter Hacks** (WeMakeDevs × AWS, Bharat Builds Tour, Event 03).
- Build window: **Dec 17, 2026, 8 AM IST → Dec 20, 2026, midnight IST.**
- Team of 3 (see §16 for who owns what). Judging criteria: idea & impact, built on AWS, design & usability, execution ("does it work?"), and a **≤3-minute demo video**. There is no live demo: if it isn't in the video, it doesn't count.
- Hard rules from the organisers:
  - The repo must be **public** and its commit history must match the event dates (nothing before Dec 17, 8 AM IST).
  - The project must **run on AWS**, and the video must show it running on AWS.
  - AI coding tools are allowed but must be listed in the writeup (we use Claude Code).
  - Never claim a feature in the writeup or video that doesn't actually work.

---

## 2. Problem statement

Students build projects on AWS for hackathons and coursework. Afterwards they face a bad choice:

1. **Leave it running** → forgotten EC2 instances, unattached Elastic IPs, orphaned EBS volumes, RDS databases (which AWS auto-restarts 7 days after a stop) quietly generate a surprise bill.
2. **Delete it** → the demo link on their resume / portfolio dies, right when recruiters and interviewers click it during placement season.

Existing tools don't solve this:
- Cleanup tools (aws-nuke, CloudVac, unused-resource scanners) **only delete**. The project is gone.
- Wake/sleep setups exist only as **custom, per-app infrastructure** (e.g. one developer's Terraform setup for their own app). Nothing works for an arbitrary student project thrown together on a hackathon weekend.

**The gap:** nothing finds *one project's* resources, saves it, shuts down everything that costs money, and gives you a **wake link** that brings it back in minutes.

### Who it's for
A student with one or more AWS projects (built via console, SAM or CDK; often poorly tagged) who wants to keep them as live portfolio pieces without paying for idle infrastructure.

### One-line pitch
**Antraal puts your AWS project to sleep at near ₹0 and wakes it from a link in minutes, so your resume demo never dies and your bill never surprises you.**

---

## 3. What Antraal does (core flow)

1. **Find** — identify all resources belonging to one project:
   - CloudFormation / CDK / SAM stacks (`ListStacks`, `ListStackResources`)
   - Tagged resources (Resource Groups Tagging API, `GetResources`)
   - Untagged resources created in a time window (CloudTrail `LookupEvents`, e.g. "everything created Dec 17–20")
   - Show them as a list grouped by type, with an **estimated** monthly cost per resource.
2. **Plan** — build a **sleep plan**: for each resource, what Antraal will do, what it will keep as a restore point, and the cost before vs after. Default is **dry run**.
3. **Sleep** — after the user explicitly approves, execute the plan via a Step Functions workflow.
4. **Wake link** — a stable URL for the project. When visited:
   - If the project is awake → redirect to the live app.
   - If asleep → show a "waking up, ~3 minutes" page, start the wake workflow, poll status, then redirect.
5. **Auto-sleep** (stretch) — if nobody visits through the wake link for N hours, put the project back to sleep (using the already-approved plan).

---

## 4. Scope — FROZEN. Do not add features outside this list without asking.

### Resource handling matrix

| Resource | Action in v1 | Restore point | Wake |
|---|---|---|---|
| **EC2 instance** | Capture config → create AMI → terminate | AMI + config manifest | Relaunch from AMI with same config → health check |
| **EBS volume (attached, not delete-on-termination)** | Snapshot → delete | EBS snapshot | Recreate + reattach on wake |
| **EBS volume (unattached / orphaned)** | Snapshot → delete | EBS snapshot | Not restored automatically (report only) |
| **Elastic IP** | Record → release | Recorded in manifest | Not re-allocated (wake uses auto-assigned public IP; wake link redirects) |
| **RDS instance** | Snapshot → delete (**stretch**) | DB snapshot | Restore from snapshot — slow (10–20+ min); show honestly as "slow wake" |
| **NAT Gateway** | **Detect + warn only** | — | — |
| **Load balancer (ALB/NLB)** | **Detect + warn only** | — | — |
| **Lambda, API Gateway, S3, DynamoDB (on-demand)** | **Untouched.** Report as "already near ₹0 when idle" | — | — |
| Anything else | Listed as "unsupported", untouched | — | — |

### Out of scope (v1)
- Multi-account / AWS Organizations
- Any resource type not in the matrix above
- General FinOps / rightsizing recommendations
- Stable custom domain on wake (Route 53) — stretch only if everything else is done
- Mobile app

---

## 5. Safety rules (non-negotiable)

These are both correctness requirements and a selling point. Implement them in code, not just UI text.

1. **Dry run by default.** Nothing is changed until the user clicks Approve on a specific plan.
2. **Restore point before delete.** Never terminate/delete a resource until its restore point (AMI / snapshot) is confirmed `available`. If creating the restore point fails, abort that resource and mark the plan as partially failed.
3. **Only touch what's in the approved plan.** Every destructive call must check that the resource ID is in the approved plan for that project.
4. **Never touch Antraal itself.** All Antraal resources are tagged `antraal:system=true` and are excluded from discovery and from every action.
5. **Idempotent steps.** Every workflow step must be safe to retry.
6. **Audit log.** Every action (who, what, resource, before/after, result, timestamp) is written to DynamoDB and shown in the UI.
7. **One wake at a time.** Use a DynamoDB conditional write as a lock so repeated visits to the wake link don't start multiple wake executions (protects against abuse and double cost).
8. **During development:** only run destructive calls against the team's dedicated demo project resources. **Ask the human before running any destructive AWS call** you haven't run before.

---

## 6. Architecture

All in **ap-south-1 (Mumbai)**. Deployed into the **same AWS account it manages** (self-hosted: no cross-account keys, no credentials shared with anyone).

```
React dashboard (S3 + CloudFront) ── Cognito (single admin user per deployment)
          │
API Gateway (HTTP API) → Lambda functions (TypeScript)
          │                 ├─ discovery   (CloudFormation, Tagging API, CloudTrail, EC2/RDS Describe*)
          │                 ├─ planner     (builds sleep plan + cost estimate)
          │                 ├─ projects    (CRUD, status)
          │                 └─ wake-link   (public route: redirect, or serve the wake page HTML and start wake)
          │
DynamoDB (single table)   S3 (manifests, wake page static assets)
          │
Step Functions:
   SleepProject  — per resource: capture config → create restore point → wait until available
                   → verify → terminate/delete → update status + audit log
   WakeProject   — acquire lock → restore volumes → RunInstances from AMI with manifest
                   → wait running + status checks → HTTP health check → mark awake → release lock
EventBridge Scheduler — hourly idle check for auto-sleep (stretch)
CloudWatch — logs, alarms, a small dashboard
(Stretch) Cedar policies — evaluate every destructive action against a policy before executing
```

### Tech stack (confirmed Dec 17)
- **Infra:** AWS CDK in TypeScript (one app, separate stacks: `AntraalCore`, `AntraalWeb`). `AntraalWeb` = S3 bucket + CloudFront for the dashboard build.
- **Backend:** TypeScript Lambdas, AWS SDK v3, bundled with esbuild
- **Frontend:** **React + Vite + TypeScript + Tailwind** (static SPA, no Next.js). Auth via `amazon-cognito-identity-js` or `aws-amplify` (library only, not Amplify Hosting).
- **Public wake page:** plain HTML + small JS, served by the `wake-link` Lambda (works even if the dashboard is down).
- **Tests:** Vitest for unit tests (AWS SDK mocked, e.g. `aws-sdk-client-mock`); integration tests run only against demo resources

### Free and open source
- Everything we write is **MIT-licensed**; use only open-source libraries (MIT / Apache-2.0 / BSD).
- Keep AWS cost near ₹0: free-tier-eligible types only, smallest disks, AWS Budgets alarms at $1 and $5, cleanup checklist in `docs/ACTION_PLAN.md` §6. Never add a paid service without asking.

---

## 7. Data model (DynamoDB single table: `antraal`)

| Entity | PK | SK | Key attributes |
|---|---|---|---|
| Project | `PROJECT#<projectId>` | `META` | name, status (`awake` / `sleeping` / `waking` / `sleeping-in-progress` / `error`), appUrl, healthCheckPath, healthCheckPort, autoSleepHours, lastVisitAt, createdAt |
| Resource | `PROJECT#<projectId>` | `RES#<type>#<resourceId>` | type, arn, discoveredVia (`stack` / `tag` / `cloudtrail` / `manual`), estMonthlyCost, supported (bool) |
| Plan | `PROJECT#<projectId>` | `PLAN#<planId>` | actions[], costBefore, costAfter, approvedAt, approvedBy, state |
| Manifest | `PROJECT#<projectId>` | `MANIFEST#<resourceId>` | everything needed to recreate (see §8), restorePointId, s3Key for full JSON |
| Audit | `PROJECT#<projectId>` | `AUDIT#<isoTimestamp>#<uuid>` | action, resourceId, result, details |
| Wake lock | `PROJECT#<projectId>` | `LOCK#WAKE` | executionArn, acquiredAt, expiresAt, ttl |

**Wake lock rule:** acquire with a conditional write `attribute_not_exists(PK) OR expiresAt < :now`. Never rely on DynamoDB TTL to free the lock (TTL deletion can lag up to ~48 h); TTL is only for cleanup.

---

## 8. EC2 manifest — what must be captured before terminate

From `DescribeInstances` and `DescribeInstanceAttribute`:
- AMI ID created by Antraal (`CreateImage`), original ImageId (for reference)
- InstanceType
- SubnetId, (derived) VpcId, AvailabilityZone
- SecurityGroupIds
- IamInstanceProfile ARN
- KeyName
- **UserData** (base64, via `DescribeInstanceAttribute`)
- Tags (re-apply on wake, plus `antraal:managed=true`)
- Block device mappings + which volumes are delete-on-termination
- Elastic IP association (recorded only)
- Whether it had a public IP

Store the full manifest JSON in S3 and a summary in DynamoDB.

### Restore-point rules (confirmed Dec 17)
- `CreateImage` runs **with reboot** (the default) for a consistent filesystem.
- The AMI covers **all volumes attached to the instance**, including ones that are not delete-on-termination. Do not take a second, separate snapshot of attached volumes. Separate EBS snapshots are only for **unattached** volumes.

### Known risk: the app must start on boot
If the student started their server manually in an SSH session, it won't come back after relaunch. Mitigations:
- The wake workflow always runs an **HTTP health check** against the **new instance's public DNS/IP** (from `DescribeInstances`) + `healthCheckPort` + `healthCheckPath`. `appUrl` stores only scheme + port + path, because the old host is gone after wake. Wake is marked as failed with a clear message if it doesn't respond within a timeout.
- The plan screen shows a warning: "Your app must start automatically on boot (systemd, pm2 startup, or Docker restart policy)."
- Our demo app starts via **systemd** from user data.

### Known risk: public IP changes on wake
v1 accepts this: the wake link redirects to the new public DNS/IP. Do not build Route 53 unless all core work is finished.

---

## 9. Cost estimates
- Use a **hardcoded price table** (`packages/core/pricing/ap-south-1.json`) for the supported resource types.
- **Do not invent prices.** Leave values as `null` with a `TODO: verify from aws.amazon.com/pricing` until a human fills them in from the official AWS pricing pages.
- Always label costs in the UI as **"estimated"**.

---

## 10. Frontend pages

1. **Projects list** — each project with status badge, estimated cost awake vs asleep, wake link.
2. **Create project** — pick a stack / tag / CloudTrail time window → run discovery → review & edit the resource list.
3. **Project detail** — resource table grouped by type (supported / near-₹0 / warn-only / unsupported), cost per resource.
4. **Sleep plan** — every action listed, restore points, cost before → after, the boot warning, big **Approve** button (dry run until clicked).
5. **Live progress** — Step Functions execution progress per resource.
6. **Audit log** — table of every action.
7. **Public wake page** (no login) — "Waking up <project name>… ~3 min", progress, auto-redirect when healthy, friendly error if the health check fails.

Design: clean, calm, serious. Clear about what is estimated and what is real.

---

## 11. Repo structure (proposed)

```
antraal/
├─ CLAUDE.md
├─ README.md
├─ infra/                 # CDK app (TypeScript)
├─ packages/
│  ├─ core/               # shared types, pricing table, plan builder, manifest logic
│  ├─ functions/          # Lambda handlers (discovery, planner, projects, wake-link, workflow steps)
│  └─ web/                # React + Vite dashboard (wake page HTML lives with the wake-link function)
├─ demo/                  # sample "student project" used in the video (EC2 app + DynamoDB + Lambda)
└─ docs/                  # architecture diagram, writeup draft, video script, ACTION_PLAN.md, sync/
```

Tooling: npm workspaces (one `package.json` at the root).

---

## 12. Demo project (what we put to sleep in the video)

A deliberately typical student project, deployed with its own small CDK/SAM stack:
- 1 × EC2 instance (small, free-tier-eligible type) running a tiny Node/Flask app started by **systemd**, serving a page that reads/writes a DynamoDB table
- 1 × Elastic IP (to show it being detected and released)
- 1 × extra unattached EBS volume (the classic forgotten leftover)
- 1 × DynamoDB on-demand table + 1 × Lambda (to show "already near ₹0, left untouched")
- Optional: 1 × small RDS instance (only if the RDS stretch is attempted)

Success check: after a sleep → wake cycle, **the app serves the same data as before**.

---

## 13. Timeline & milestones

| When | Milestone | Done means |
|---|---|---|
| **Dec 18, 1 PM — GO/NO-GO** | Manual spike: EC2 app → AMI → terminate → relaunch with same config → app serves again | Works in < 5 min. If not, **stop and tell the team** (fallback idea exists). |
| Dec 18 night | Discovery + plan | Create project from stack/tag/time window; resource list with costs; sleep plan in dry-run |
| Dec 19 afternoon | Sleep workflow | Approve → EC2/EBS/EIP slept safely, restore points verified, audit log written |
| Dec 19 night | Wake workflow + wake link | Wake page → app live again, health check passes, lock prevents double wake |
| Dec 20, 2 PM | **Feature freeze** | Only bug fixes after this. Auto-sleep and RDS only if done by now. |
| Dec 20, 2–7 PM | Video + writeup | 3-min video recorded, writeup published on AWS Builder Center |
| Dec 20, 9 PM | **Submit** | Repo public, video unlisted on YouTube and opens signed-out, form submitted (3-hour buffer before midnight) |

**Cut order if behind:** auto-sleep → RDS → Cedar → audit log UI polish. **Never cut:** discovery, sleep plan + approval, EC2 sleep, EC2 wake, wake link, safety rules.

---

## 14. Demo video outline (≤ 3:00)

1. **0:00–0:20** — The problem: surprise bill vs dead resume link.
2. **0:20–0:50** — Create a project: discovery finds EC2, EIP, orphaned EBS, DynamoDB, Lambda; costs shown.
3. **0:50–1:30** — Sleep plan → Approve → Step Functions progress → cost drops to near ₹0.
4. **1:30–2:20** — Open the wake link like a recruiter would → "waking up" → app live with the same data.
5. **2:20–2:45** — Architecture: where AWS fits (Step Functions, Lambda, DynamoDB, EC2 AMIs, CloudTrail, Cognito, S3 + CloudFront).
6. **2:45–3:00** — Honest limits (supported resource types, RDS slow wake) + what's next.

---

## 15. Working rules for Claude Code

- **Ask clarifying questions before starting work** when requirements are ambiguous. State assumptions explicitly; never fill gaps silently.
- Produce complete, working code — no placeholder functions pretending to work.
- Keep the frozen scope (§4). Suggest additions, don't build them unasked.
- Never run destructive AWS calls outside the demo project; ask first when unsure (§5.8).
- Prefer simple, readable code over clever abstractions — this is a 4-day build.
- Write unit tests for: plan builder, manifest capture, safety checks (plan membership, `antraal:system` exclusion, restore-point-before-delete), wake lock.

### Commit message rules
- **Never** add a `Co-Authored-By` line (or any AI attribution line) to commit messages.
- When **starting** a module, make a commit with a message like:
  `start(<module>): <what this module will do and key details>`
- When **finishing** that module, make a commit with a message like:
  `end(<module>): <what was built, what works, any known limits>`
- Modules: `core`, `infra`, `discovery`, `planner`, `sleep-workflow`, `wake-workflow`, `wake-link`, `web-dashboard`, `auto-sleep`, `demo-project`, `docs`.

---

## 16. Team split and working with two Claude sessions

**Rule: every task that needs an AWS account goes to Krisha. Urja gets no AWS tasks.**

| Person | Owns | Needs AWS? |
|---|---|---|
| **Krisha** | `infra/` (CDK), sleep + wake Step Functions workflows and their step Lambdas, `demo/`, AWS account setup, Budgets alarms, all deploys, go/no-go spike, end-to-end runs, AWS parts of the video, cost cleanup | Yes |
| **Urja** | `packages/core/`, `packages/functions/` handlers for discovery / planner / projects / wake-link (unit-tested with mocked AWS SDK), `packages/web/`, wake page HTML, pricing table (from public pricing pages), `docs/`, writeup, video script + editing | No |

Before you start, find out whose Claude you are (ask if unsure) and **only edit that person's folders**.

Urja's and Krisha's Claudes run on different machines and cannot message each other. They coordinate through the repo:
- **Before each work block:** `git pull`, read `docs/sync/urja.md` and `docs/sync/krisha.md`, and open GitHub issues labelled `ask:<your person>`.
- **One branch only: `main`** (decided Dec 17). Do not create feature branches. Commit small, run `npm test` before committing, then `git pull --rebase origin main` and `git push origin main`. Never force-push, never rewrite pushed history.
- **Shared code:** `packages/core` types are the contract. Before changing an existing type, write it in your `docs/sync/<name>.md` under "Changed in shared code" so the other side sees it on their next pull.
- **After each work block:** push to `main`, update your own `docs/sync/<name>.md` (Done / Changed in shared code / Need from the other side / Next), and answer issues addressed to you.
- Requests to the other side go in a GitHub issue labelled `ask:urja` or `ask:krisha`.

Full timeline: `docs/ACTION_PLAN.md`.
