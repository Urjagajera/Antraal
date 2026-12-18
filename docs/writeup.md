# Writeup draft (for AWS Builder Center)

> **Draft, Dec 18.** Every sentence marked **[verify on AWS]** must be checked against a real run before publishing,
> and removed or reworded if it is not true. Delete this note and all markers before publishing.

---

## Antraal: put your AWS project to sleep, wake it from a link

*Antraal (अंतराल) means "interval": the gap between two active periods.*

### The problem

Students build projects on AWS for hackathons and coursework, and afterwards face a bad choice:

- **Leave it running**, and a forgotten EC2 instance, an unattached Elastic IP or an orphaned EBS volume quietly adds to the bill every month.
- **Delete it**, and the "live demo" link on the resume dies, usually right when a recruiter clicks it during placement season.

Cleanup tools only delete. Wake/sleep setups exist only as custom infrastructure written for one specific app. Nothing finds *one project's* resources, keeps a restore point, shuts down what costs money, and brings it back from a link.

### What Antraal does

1. **Find.** Point Antraal at a CloudFormation/CDK/SAM stack, a tag, or a time window (it reads CloudTrail to find untagged resources created on those dates). It lists everything with an *estimated* monthly cost, grouped into: can sleep, already near ₹0 when idle, warn only, unsupported.
2. **Plan.** It builds a sleep plan: for each resource, the action, the restore point it keeps, and the estimated cost before and after. This is a dry run. Nothing changes. Each plan is built from what exists in AWS at that moment, so a project can sleep and wake again and again. **[verify on AWS: a second cycle]**
3. **Sleep.** After you approve, a Step Functions workflow saves each instance's configuration, creates an AMI (or a snapshot for loose volumes), waits until it is confirmed available, and only then terminates or deletes. **[verify on AWS]**
4. **Wake link.** Each project gets a stable link. If the project is asleep, visitors see a "waking up" page while Antraal relaunches the instance from its AMI with the same settings, checks the app answers on its new address, and redirects. If the wake fails, the page says why and offers "Try again". **[verify on AWS]**, including the measured wake time.

### Safety first, in code

Antraal deletes things, so the safety rules are enforced in code and unit-tested, not just written in the UI:

- Dry run by default; nothing runs until a plan is explicitly approved, and approval is a single atomic DynamoDB transaction (a double click cannot start two sleeps).
- No resource is deleted before its restore point is confirmed `available`.
- Every destructive call checks that the resource is in the approved plan. The plan also lists every disk that goes away with an instance.
- Elastic IPs still used by something that keeps running, and instances owned by an Auto Scaling group, are left alone.
- Antraal never touches its own resources (tagged `antraal:system=true`): excluded at discovery and checked again before every action.
- One wake at a time: a conditional-write lock in DynamoDB, with expiry checked in the condition itself rather than relying on TTL.
- Every action goes to an audit log that the dashboard shows.

### How it is built on AWS

*(Diagram: `docs/architecture.md`.)*

- **Dashboard:** React + Vite + Tailwind, hosted on **S3 + CloudFront**, sign-in with **Amazon Cognito**.
- **API:** **API Gateway HTTP API** with a Cognito JWT authorizer, and TypeScript **Lambda** functions (AWS SDK v3): discovery, projects, planner, and a public wake-link function that serves the wake page itself, so it works even if the dashboard is down.
- **Workflows:** **AWS Step Functions** for sleep and wake.
- **State:** a single **DynamoDB** table (projects, resources, plans, manifests, audit log, wake lock); full manifests in **S3**.
- **Discovery:** **CloudFormation**, the **Resource Groups Tagging API**, **CloudTrail** event history, EC2 Describe APIs.
- **Restore points:** **EC2 AMIs** and **EBS snapshots**.
- Self-hosted: it runs in the same account it manages, so no credentials are shared with anyone.

### What it costs

Prices are estimates from a hardcoded table filled in from the official AWS pricing pages and are always labelled "estimated". For our demo project (one t3.micro, its public IP, 9 GiB of disk) that is about $12.65 a month awake and about $0.45 asleep. **[verify on AWS: the dashboard shows the same numbers]**

### Honest limits

- Supported today: EC2 instances, attached and unattached EBS volumes, Elastic IPs. NAT gateways and load balancers are detected and warned about but not changed. Lambda, API Gateway, S3 and on-demand DynamoDB are left as they are (already near zero when idle).
- The public IP changes after wake; the wake link handles the redirect. Share the wake link, not the IP.
- The app must start on boot (systemd, pm2 startup, or a Docker restart policy). Antraal warns about this and fails the wake with a clear message if the health check does not pass.
- Single account, single admin user. RDS and automatic sleep after idle hours are future work **[update if the stretch goals are done and tested]**.

### Built with

- Team of three, Dec 17–20, 2026, for Winter Hacks (WeMakeDevs × AWS).
- **AI tools:** Claude Code was used to help write code, tests and docs.
- Open source under the MIT license: **[repo link]**
- Demo video: **[YouTube link]**
