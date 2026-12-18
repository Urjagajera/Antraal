# Demo video script (≤ 3:00)

Rule: **if it is not in the video, it does not count**, and **never show or say anything that does not work**.
Every shot marked **[AWS]** must be recorded on the real deployment (Krisha). Shots marked **[local]** can be recorded by Urja.
Lines in *italics* are the voice-over. Target ~150 words per minute, so about 430 spoken words in total.

| Time | Shot | Voice-over |
|---|---|---|
| **0:00–0:20** | **The problem.** [local] A resume with a "Live demo" link → click → browser error page. Cut to an AWS bill email with a surprise amount (blur any real numbers or use a mock-up clearly labelled "example"). | *You built something great at a hackathon. Now you have two bad choices. Leave it running, and a forgotten server quietly bills you every month. Or delete it, and the demo link on your resume dies, right when a recruiter clicks it.* |
| **0:20–0:50** | **Create a project.** [AWS] Sign in → New project → pick the `AntraalDemo` stack → Find resources. The list appears: EC2 instance, Elastic IP, the forgotten 1 GiB volume, DynamoDB table, Lambda. Point at the groups and the "estimated" labels. | *Antraal fixes that. Point it at your project: a CloudFormation stack, a tag, or just the dates you built it. It finds everything that belongs to it, even the volume you forgot about, and groups it by what it costs when idle. The DynamoDB table and the Lambda are already near zero, so Antraal leaves them alone.* |
| **0:50–1:30** | **Sleep.** [AWS] Plan sleep (dry run) → plan screen: each action, the restore point (AMI, snapshot), cost before → after, the boot warning. Tick the box → Approve → progress page: steps turn green per resource → "Everything is asleep". Quick cut to the EC2 console: instance terminated, AMI available. Then the audit log. | *Nothing changes until you approve a plan. Antraal shows every action and the restore point it keeps first. Approve, and a Step Functions workflow takes over: it saves the configuration, creates the image, waits until it is confirmed, and only then terminates. Every step is written to an audit log. What's left to pay for is the storage of the image.* |
| **1:30–2:20** | **Wake.** [AWS] Copy the wake link from the project page and open it in a private window, as a recruiter would → "Waking up… about 3 minutes" page → (speed up 4×, show a timer) → redirect to the guestbook app → the same notes as before; the footer shows a new instance ID with the original install record. | *Now the recruiter clicks your link. Antraal shows a friendly waiting page and relaunches the server from its image, with the same settings. It checks the app really answers, then sends the visitor straight in. Same app, same data. If five people click at once, only one wake starts.* |
| **2:20–2:45** | **Architecture.** [local] `docs/architecture.md` main diagram, animated or highlighted piece by piece. | *Under the hood: a React dashboard on S3 and CloudFront, Cognito sign-in, Lambda behind API Gateway, DynamoDB for state and the audit log, Step Functions for sleep and wake, EC2 images and snapshots as restore points, and CloudTrail to find untagged resources. Everything is self-hosted in your own account.* |
| **2:45–3:00** | **Honest limits.** [local] A simple card listing supported types and what's next. | *Today Antraal sleeps EC2, EBS and Elastic IPs, and warns about NAT gateways and load balancers. Waking takes a few minutes, and your app must start on boot. Next: databases and automatic sleep after idle hours. Antraal: your project rests in the gap.* |

## Before recording: checklist

- [ ] A full sleep → wake cycle has worked on AWS at least twice (Krisha's notes in `docs/sync/krisha.md`).
- [ ] Prices are filled in (`npm run check:prices` passes) before showing cost numbers. Do not say "a few cents": with AWS's list prices the sleeping demo project is about $0.45 a month (see `docs/pricing-checklist.md`).
- [ ] The wake time in the voice-over matches what was measured. Change "a few minutes" / "about 3 minutes" if not.
- [ ] "Five clicks, one wake" only if tested on AWS (unit-tested today; **[verify on AWS]**).
- [ ] Auto-sleep and RDS are **not** mentioned as working unless they were built and tested.
- [ ] No account IDs, emails or real bills visible (blur if needed).
- [ ] Video is ≤ 3:00, unlisted on YouTube, opens when signed out.
