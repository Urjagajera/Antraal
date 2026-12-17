# Go/no-go spike runbook (Krisha, Dec 18, decide by 1 PM IST)

**Question:** can we put the demo EC2 app to sleep and bring it back, with the same data, in under 5 minutes?

**GO** means all three:
1. The relaunched instance passes the health check within **5 minutes** of `RunInstances`.
2. The guestbook shows the **same notes** as before (DynamoDB).
3. The footer still says "App installed on **<old instance ID>**" (the root disk came back from the AMI).

If it's NO-GO, stop and tell the team (CLAUDE.md §13).

## Before you start (one time)

- Node 22, AWS CLI v2, `npm install` at the repo root.
- `aws configure` (region `ap-south-1`), `aws sts get-caller-identity` works.
- `npx cdk bootstrap aws://<account-id>/ap-south-1` (from `demo/`).
- Budgets alarms at $1 and $5 are set up (ACTION_PLAN §2).

## 1. Deploy the demo

```bash
cd demo
npx cdk deploy AntraalDemo
```

Open the `AppUrl` output. It needs about 1 minute after the deploy finishes on the first boot.
Post 2–3 notes so there is data to compare.

## 2. Run the spike

From the repo root:

```bash
npx tsx demo/scripts/spike.ts
```

It asks you to type the instance ID before it changes anything. Then it does what Antraal's
workflows will do, using the same `@antraal/core` code:

| Step | What happens |
|---|---|
| Safety | Refuses unless the instance is tagged `project=antraal-demo` and not `antraal:system` |
| Before | Reads the notes and the install record from the app |
| Capture | DescribeInstances / DescribeVolumes / DescribeInstanceAttribute(userData) / DescribeAddresses → `buildEc2Manifest` |
| Restore point | `CreateImage` with reboot, waits until the AMI is `available` (never terminates before that) |
| Sleep | `TerminateInstances` |
| Wake | `RunInstances(buildRunInstancesInput(manifest))` → waits for `running` → polls `http://<new public DNS>/health` |
| After | Compares notes and the install record, prints GO / NO-GO with timings |

The report (timings, manifest, new instance ID) is saved in `demo/scripts/out/` (not committed).
Exit code: 0 = GO, 2 = NO-GO, 1 = stopped by an error before or during the run.

The Elastic IP is **not** released by the spike (CloudFormation owns it). The relaunched instance
gets a new auto-assigned public IP, the same as a real wake.

## 3. Write down the result

In `docs/sync/krisha.md`: GO/NO-GO, AMI time, wake time, and anything in the real AWS responses
that did not match the core manifest types (for Urja).

## 4. Clean up

The script prints the exact commands. In short:

- Terminate the relaunched instance when you are done with it.
- Deregister the spike AMI and delete its snapshot (both tagged `antraal:spike=true`).
- If you want a fresh demo for the next test: terminate the relaunched instance first, then
  `npx cdk destroy AntraalDemo` and deploy again (see `demo/README.md` → Cleanup).

## Doing it by hand (if the script breaks)

```bash
aws ec2 describe-instances --instance-ids <id>                                # note subnet, SG, profile ARN
aws ec2 describe-instance-attribute --instance-id <id> --attribute userData   # save it, before terminating
aws ec2 create-image --instance-id <id> --name antraal-spike-manual
aws ec2 wait image-available --image-ids <ami>
aws ec2 terminate-instances --instance-ids <id>
aws ec2 run-instances --image-id <ami> --instance-type t3.micro \
  --network-interfaces "DeviceIndex=0,SubnetId=<subnet>,Groups=<sg>,AssociatePublicIpAddress=true" \
  --iam-instance-profile Arn=<profile-arn> --user-data file://user-data.txt
```

The AWS CLI base64-encodes `--user-data` itself, so decode the saved value into `user-data.txt` first.
