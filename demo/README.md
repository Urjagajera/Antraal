# Demo project: Campus Guestbook

This is the "student project" Antraal puts to sleep in the video. It is deliberately ordinary:
the kind of thing someone builds over a hackathon weekend and then forgets about.

| Resource | Why it's here | What Antraal does with it |
|---|---|---|
| EC2 `t3.micro` running a small Node app (started by systemd) | The thing that costs money while idle | AMI → terminate → relaunch on wake |
| Elastic IP on that instance | Classic "forgot to release it" cost | Recorded → released |
| Extra 1 GiB EBS volume, never attached | The orphaned leftover | Snapshot → delete (not restored) |
| DynamoDB table (on-demand) | Where the guestbook notes live | Left alone, already near ₹0 |
| Small Lambda (`notes-digest`) | Shows serverless bits are left alone | Left alone, already near ₹0 |

Everything is in its own small VPC (public subnet only, no NAT Gateway) in `ap-south-1`,
and every resource is tagged `project=antraal-demo`, so discovery works by stack name
(`AntraalDemo`) or by tag.

Success check for a sleep → wake cycle: the page shows the same notes as before,
served from a **new** instance ID.

Work in progress: stack, app and tests land in the next commits.
