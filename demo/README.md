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

## Deploy (Krisha, needs AWS)

Needs Node 22, AWS CLI v2 logged in to the team account, and `cdk bootstrap` done once in `ap-south-1`.

```bash
npm install
cd demo
npx cdk deploy AntraalDemo
```

Takes ~3 minutes. The first boot then needs ~1 more minute (it downloads Node.js and the AWS SDK).
The outputs give you the `AppUrl`, instance ID, Elastic IP, leftover volume ID and table name.
Open the `AppUrl`, leave a couple of notes, and you have "data" to check after a wake.

## Using it with Antraal

| Field in "Create project" | Value |
|---|---|
| Discovery | stack `AntraalDemo`, or tag `project` = `antraal-demo` |
| App scheme / port / path | `http` / `80` / `/` |
| Health check port / path | `80` / `/health` |

## How the app survives a sleep → wake

- The app is started by **systemd** (`guestbook.service`), so it comes back on every boot.
- User data runs again on every relaunched instance (new instance ID), so it is idempotent:
  Node.js and `node_modules` are already in the AMI and are skipped; files are only rewritten
  if they changed.
- The page footer shows the instance that is serving it now and the instance the app was first
  installed on (from `/var/lib/guestbook/install.json` on the root disk). After a wake the first
  one is new and the second one is old: proof that the disk came back from the AMI.
- Each note also records the instance it was written on.

## Run the app locally

```bash
TABLE_NAME=<table> AWS_REGION=ap-south-1 PORT=8080 node demo/app/server.mjs
```

Unit tests (`npm test` at the repo root) run the app against an in-memory store and check the
stack template, the user data size limit (16 KB) and that the user data is valid bash.

## Cleanup

`npx cdk destroy AntraalDemo` removes everything **the stack created**. After Antraal has slept
and woken the app, there are things the stack does not know about. Remove them first, or the
VPC deletion fails:

- the relaunched instance (tagged `antraal:managed=true`), which sits in the stack's subnet
- Antraal's AMI and its snapshots, and the snapshot of the leftover volume

The full list is in `docs/ACTION_PLAN.md` §6.

Don't `cdk deploy` the demo again after a sleep: CloudFormation still thinks it owns the old
instance and Elastic IP. Destroy and deploy fresh instead.
