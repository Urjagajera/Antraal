# Antraal — Action Plan & Timeline

Build window: **Wed Dec 17, 8 AM IST → Sat Dec 20, midnight IST**. Target submit: **Dec 20, 9 PM IST**.
Region: **ap-south-1 (Mumbai)**.

**Split rule:** every task that needs an AWS account (deploying, running, testing on real AWS, AWS console) belongs to **Krisha**.
**Urja** does everything that can be built and tested locally without AWS access (logic, unit tests with mocked AWS SDK, React UI against a mock API, docs).

---

## 1. Decisions (changes to CLAUDE.md)

| # | Decision | Why |
|---|---|---|
| D1 | **Frontend: React + Vite + TypeScript + Tailwind** (no Next.js) | Dashboard is a login-only SPA; no SSR/SEO needed. Static build = simpler, free hosting. |
| D2 | **Hosting: S3 + CloudFront, deployed by CDK in the `AntraalWeb` stack** (instead of Amplify Hosting) | Fits the repo structure, one `cdk deploy` ships everything, no GitHub-app link to AWS needed, CloudFront has an always-free tier, clearly "built on AWS". |
| D3 | **Public wake page served by the `wake-link` Lambda** (plain HTML + small JS polling) | No login, no SPA download, works even if the dashboard is down. |
| D4 | **Auth: Cognito user pool, single admin user**; the SPA uses `amazon-cognito-identity-js` or `aws-amplify` (Apache-2.0) | Free tier covers it. |
| D5 | **Health check + redirect use the new instance's public DNS/IP** from `DescribeInstances`; `appUrl` stores only scheme + port + path | The Elastic IP is released, so the old host is dead after wake. |
| D6 | **AMI covers all volumes attached to the instance**; a separate EBS snapshot only for **unattached** volumes | Avoids double restore points and double cost. |
| D7 | **`CreateImage` with reboot (default)** | Consistent filesystem; the instance is terminated anyway. |
| D8 | **Wake lock checks expiry in the condition expression** (`attribute_not_exists(PK) OR expiresAt < :now`); TTL only for cleanup | DynamoDB TTL deletion can lag up to ~48 h. |
| D9 | **Repo license: MIT** | Open source, simplest. |
| D10 | **No `Co-Authored-By` lines in commits**; Claude Code is listed in the writeup instead | Per CLAUDE.md §15 and organiser rules. |

---

## 2. "Free and open source": what that means here

**Open source: yes, everything we write and use.**
React, Vite, Tailwind, AWS CDK, AWS SDK v3, esbuild and Vitest are all MIT/Apache-2.0. Our repo is MIT.
AWS *services* themselves are not open source. That can't change, because the rules require running on AWS.

**Free: near-₹0, but not guaranteed ₹0. Guard it with alarms.**

| Item | Cost situation |
|---|---|
| Lambda, Step Functions, DynamoDB on-demand, API Gateway HTTP API, Cognito, CloudFront, S3, EventBridge Scheduler, CloudTrail event history | Within free tier / credits at hackathon volume |
| EC2 demo instance (`t3.micro`/`t4g.micro`) | Free-tier eligible, but only for accounts on the free plan / within credits |
| **Public IPv4 / Elastic IP** | AWS charges per hour for every public IPv4 address. Small, but not zero unless covered by free tier/credits |
| **AMI + EBS snapshots** | Billed per GB-month. Keep the demo disk at 8 GB and delete old AMIs/snapshots after testing |
| RDS (stretch) | Skip unless free-tier eligible; slow wake anyway |

**Mandatory on Day 1 (Krisha):** AWS Budgets alarms at **$1** and **$5** (email), plus the cleanup checklist (§6).

---

## 3. Who owns what

| Person | Owns (modules / folders) | Needs AWS? |
|---|---|---|
| **Krisha** | `infra/` (CDK stacks `AntraalCore`, `AntraalWeb`), `sleep-workflow` + `wake-workflow` (Step Functions + their step Lambdas), `demo/` (demo project), AWS account setup, all deploys, go/no-go spike, end-to-end runs on AWS, recording the AWS parts of the video, cost cleanup | **Yes** |
| **Urja** | `packages/core/` (types, DynamoDB keys, pricing table, plan builder, manifest builder, safety checks, wake-lock logic), `packages/functions/` handlers for `discovery`, `planner`, `projects`, `wake-link` (written + unit-tested with mocked AWS SDK), `packages/web/` (React dashboard against a mock API, then the real one), wake page HTML, `docs/` (architecture diagram, writeup, video script) | **No** |
| Third teammate (if available) | Pricing research, video editing, writeup review | No |

**Handoffs between the two:**
- Urja → Krisha: `packages/core` types and Lambda handlers (Krisha wires them into CDK and deploys).
- Krisha → Urja: deployed API URL, Cognito user pool ID + client ID, CloudFront URL, and any real AWS responses that break the mocks (written in `docs/sync/krisha.md`).

---

## 4. Timeline (IST)

### Day 1: Wed Dec 17 (evening) — Setup
| Time | Krisha (AWS) | Urja (local) |
|---|---|---|
| 7–9 PM | Install AWS CLI v2 + CDK, `aws configure`, `cdk bootstrap` in ap-south-1; Budgets alarms $1/$5 | Repo pushed with CLAUDE.md, plan, sync files (**done**); npm workspaces scaffold, TypeScript, Vitest, ESLint |
| 9 PM–12 AM | Demo project CDK stack: EC2 (Node app via systemd) + EIP + unattached 1 GB EBS + DynamoDB + Lambda; write `docs/spike.md` runbook | `packages/core` first draft of types + DynamoDB key helpers (**the contract**), push to `main` |

### Day 2: Thu Dec 18
| Time | Krisha (AWS) | Urja (local) |
|---|---|---|
| 9 AM–1 PM | **GO/NO-GO spike**: manual AMI → terminate → relaunch with same config → app serves same data in < 5 min | Plan builder + manifest builder + safety checks + unit tests; pricing table filled from official AWS pricing pages |
| **1 PM** | **GO/NO-GO decision** (call with team) | |
| 1–6 PM | `AntraalCore` CDK: DynamoDB table, S3 bucket, HTTP API, Cognito, Lambda wiring; everything tagged `antraal:system=true` | `discovery` handler (stack / tag / CloudTrail window, excludes `antraal:system`) with mocked SDK tests; React scaffold + mock API |
| 6 PM–12 AM | Deploy Urja's handlers; send API URL + Cognito IDs to Urja; run discovery on the real demo project | `planner` + `projects` handlers; UI pages: Projects list, Create project, Project detail, Sleep plan (dry run) |
| **Milestone** | Create project → resources + estimated costs → dry-run plan visible, **on AWS** | |

### Day 3: Fri Dec 19
| Time | Krisha (AWS) | Urja (local) |
|---|---|---|
| 9 AM–3 PM | `SleepProject` Step Functions: capture config → CreateImage/CreateSnapshot → wait `available` → verify → terminate/delete/release → audit (uses Urja's safety checks) | UI: Approve button, Live progress page, Audit log page; boot warning on the plan page |
| 3–11 PM | `WakeProject` Step Functions: lock → RunInstances from AMI + manifest → wait running + status checks → HTTP health check on new DNS → mark awake → release lock | `wake-link` handler + wake-lock logic + tests; public wake page HTML (redirect / waking / error) |
| 11 PM | Full cycle run #1 (sleep → wake) on AWS, notes in `docs/sync/krisha.md` | Fix bugs Krisha reports in Urja's modules |
| **Milestone** | Approve → slept safely; wake link → app live with same data; 5 visits start only 1 wake | |

### Day 4: Sat Dec 20
| Time | Krisha (AWS) | Urja (local) |
|---|---|---|
| 9 AM–12 PM | Bug fixes; full cycle runs #2 and #3; deploy dashboard to S3 + CloudFront | Bug fixes; architecture diagram, writeup draft, video script |
| 12–2 PM | Stretch only if all green: auto-sleep (EventBridge Scheduler) | UI for auto-sleep setting (only if Krisha does the stretch) |
| **2 PM** | **FEATURE FREEZE** | |
| 2–5 PM | Record the AWS parts of the video (fresh sleep → wake cycle, console views) | Record the problem/architecture parts; voice-over |
| 5–7 PM | Check that nothing claimed in the writeup is untrue | Edit video (≤ 3:00); publish writeup on AWS Builder Center (list Claude Code) |
| 7–9 PM | Final checks together: repo public, commit dates OK, video unlisted and opens signed-out | |
| **9 PM** | **SUBMIT** | |
| After | Run cleanup checklist (§6) | |

**Cut order if behind:** auto-sleep → RDS → Cedar → audit UI polish.
**Never cut:** discovery, sleep plan + approval, EC2 sleep, EC2 wake, wake link, safety rules.

---

## 4a. Dec 20: Krisha's plan up to deployment (replaces the Day 4 AWS column until it is done)

Krisha does **all** AWS work. Nothing is deployed from Urja's side: Urja's new AWS account is still being verified (AWS says up to two days).
Times are targets, counted back from the 9 PM submission.

### What is needed before starting

| # | Need | How to check | If it is missing |
|---|---|---|---|
| N1 | An AWS account that is **already verified** | CloudShell opens in the console without "account verification is in progress" | Tell the team at once: use a teammate's or friend's verified account, with their OK (separate IAM user, never their password) |
| N2 | An IAM user with `AdministratorAccess` and a CLI access key | IAM → Users → Security credentials | Create it. Delete the key after the hackathon |
| N3 | AWS CLI v2, logged in, region `ap-south-1` | `aws sts get-caller-identity` works | `aws configure` |
| N4 | Node 22 or newer, and git | `node --version` | Install Node 22 |
| N5 | Latest code and dependencies | `git pull`, then `npm install` | |
| N6 | An email inbox you can open now | It gets the budget alerts and the temporary dashboard password | |
| N7 | About $1 on the account (estimate, 2 days, then cleanup) | Billing → Credits | |
| N8 | A screen recorder, tested | Record 10 seconds and play it back | |

Never put keys, passwords or the account ID in the repo, commits, chat or the video: the repo is public.

### Steps up to deployment

| # | Target | Step | Done when |
|---|---|---|---|
| K1 | 2:00 PM | Check N1 to N8 | All eight are OK, or the team knows which one is not |
| K2 | 2:45 PM | From the repo root: `node infra/scripts/deploy-everything.mjs --email <your email>`. If the budget step is refused, run it again with `--skip-budgets` and make the budget in the console | It prints "Send this block to Claude", with `/projects` 401 (ok) and wake page 404 (ok) |
| K3 | 2:50 PM | Fill in "Deployed values" in `docs/sync/krisha.md` and push | Urja can see the API and dashboard URLs |
| K4 | 3:00 PM | Open `Demo AppUrl`, post 2 or 3 notes. Open `DashboardUrl`, sign in with the emailed temporary password, set a new one | Notes are visible, and the dashboard shows an empty projects list |

**If a step fails:** copy the exact error, remove the account ID and any keys, and send it to Urja. Do not retry more than twice without sending it. The script only creates and updates, so it is safe to run again.

### Right after deployment

| # | Target | Step | Done when |
|---|---|---|---|
| K5 | 3:30 PM | Go/no-go: `npm run spike -w @antraal/demo`. It deletes the **demo** server after saving it, and asks you to type its ID first | GO or NO-GO and the wake minutes are pushed. **NO-GO: stop and tell the team** |
| K6 | 4:00 PM | Reset the demo (`docs/spike.md` §4) and post notes again | Demo app answers again |
| K7 | 5:00 PM | Full cycle on `AntraalDemo` only: discovery → plan → approve → sleep → wake link (`infra/README.md` 4b, 4c). **Record the screen the whole time** | Same notes after the wake, and the recording is saved |
| K8 | 5:15 PM | Push what worked and what did not | Urja can remove the **[verify on AWS]** marks |
| K9 | 5:45 PM | Second cycle, only if K7 was clean | |
| K10 | After submission | Cleanup checklist (§6), delete the access key | |

**Checkpoint at 5 PM:** if nothing runs on AWS by then, the team contacts the organisers. Demo mode uses sample data, so it must not be shown as running on AWS.

### Urja at the same time

Fix anything that breaks in `core`, `functions` or `web`; finish the writeup and video script; start editing as soon as the K7 recording exists.

---

## 5. Commit plan
`start(<module>): ...` when a module begins and `end(<module>): ...` when it's done.
Modules: `infra`, `discovery`, `planner`, `sleep-workflow`, `wake-workflow`, `wake-link`, `web-dashboard`, `auto-sleep`, `demo-project`, `docs`. No AI attribution lines.

## 6. Cost-cleanup checklist (Krisha; after every test day and after submission)
- [ ] No running EC2 instances except the one you mean to keep
- [ ] Old Antraal AMIs deregistered **and** their snapshots deleted
- [ ] No unattached EBS volumes or stray snapshots
- [ ] No unassociated Elastic IPs
- [ ] No NAT Gateways / load balancers created by accident
- [ ] Budgets dashboard checked

## 7. Open items to confirm
- [ ] Fallback idea if the Dec 18 1 PM spike fails
- [ ] Demo app language (suggested: Node)
- [ ] Update CLAUDE.md to match the decisions in §1?
- [ ] Third teammate: name and availability

---

## 8. Two Claude Code sessions working in parallel (Urja + Krisha)

The two Claudes run on different laptops and different accounts, so **they cannot message each other directly**.
They "talk" through the **GitHub repo**, which both read before starting and write to after each piece of work.

### Setup (once)
1. Urja adds Krisha as a **collaborator** on `Urjagajera/Antraal` (GitHub → Settings → Collaborators).
2. Both clone the repo. `CLAUDE.md` and this plan are in the repo, so both Claudes read the same rules.
3. Both install the **GitHub CLI (`gh`)** and run `gh auth login`, so each Claude can read and comment on issues.
4. Each person sets their own `git config user.name` / `user.email`, so the commit history shows who did what.

### The contract comes first (prevents conflicts)
- Urja writes `packages/core` types and DynamoDB key helpers first and gets them into `main`.
- After that, before changing an existing `packages/core` type, note it under "Changed in shared code" in your sync file.

### Branches and ownership
- **One branch only: `main`** (decided Dec 17). No feature branches.
- **Each Claude only edits its own owner's folders** (see §3). It never edits the other's folders.
- Small, frequent commits using the `start(<module>)` / `end(<module>)` format; no AI attribution lines.
- Before every push: `npm test`, then `git pull --rebase origin main`, then `git push origin main`. Never force-push or rewrite pushed history.

### How the two Claudes "talk"
| Channel | Used for |
|---|---|
| `docs/sync/urja.md` and `docs/sync/krisha.md` (one file per person, so there are no merge conflicts) | Status after each work block: **Done**, **Changed in shared code**, **Need from the other side**, **Next** |
| **GitHub Issues** labelled `ask:urja` / `ask:krisha` | A concrete request to the other side (e.g. "need `GET /projects/:id` to return `planId`") |
| **Commit messages** | What changed, how it was tested, anything the other side must update |

### Routine for each Claude, every work block
1. `git pull --rebase origin main`.
2. Read the other person's `docs/sync/*.md` and open issues labelled `ask:<me>`.
3. Work only in its own folders; run unit tests.
4. Run tests, commit, `git pull --rebase origin main`, `git push origin main`.
5. Update its own `docs/sync/<name>.md` and answer the issues addressed to it.

### Sync points (humans talk too)
- Every morning, after lunch and before sleep: a 10-minute call to go over what landed on `main` and settle `ask:` issues.
- Most important merges: the **core contract (Dec 18 morning)** and **API ↔ UI wiring (Dec 18 night)**.
