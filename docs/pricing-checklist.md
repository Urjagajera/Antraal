# Pricing checklist (ap-south-1, Mumbai)

CLAUDE.md §9: **prices are never invented.** A person fills every value in
[`packages/core/pricing/ap-south-1.json`](../packages/core/pricing/ap-south-1.json)
from the official AWS pricing pages. No AWS account is needed. About 10 minutes.

All values are **USD**, Linux, On-Demand, region **Asia Pacific (Mumbai)**.
Copy the number exactly as shown (e.g. `0.0112`), without the `$`.

| JSON field | Page | What to read |
|---|---|---|
| `ec2.onDemandHourly["t2.micro"]`, `["t3.micro"]`, `["t3.small"]`, `["t4g.micro"]`, `["t4g.small"]` | https://aws.amazon.com/ec2/pricing/on-demand/ | Region: Asia Pacific (Mumbai), OS: Linux. "On-Demand hourly rate" for each instance type. |
| `ebs.gbMonth.gp3` | https://aws.amazon.com/ebs/pricing/ | Region: Mumbai. General Purpose SSD (gp3) **Storage**, price per GB-month. |
| `ebs.gbMonth.gp2` | same page | General Purpose SSD (gp2) volumes, price per GB-month. |
| `ebs.snapshotGbMonth` | same page, "Amazon EBS Snapshots" | **Standard** snapshot storage, price per GB-month (not Archive). |
| `publicIpv4.hourly` | https://aws.amazon.com/vpc/pricing/ | "Public IPv4 Address" section: hourly charge per public IPv4 address (in use or idle). |
| `natGateway.hourly` | https://aws.amazon.com/vpc/pricing/ | "NAT Gateway" section, Mumbai: price per NAT Gateway-hour (not the per-GB data price). |
| `loadBalancer.albHourly` | https://aws.amazon.com/elasticloadbalancing/pricing/ | Application Load Balancer, Mumbai: price per ALB-hour (not LCU). |
| `loadBalancer.nlbHourly` | same page | Network Load Balancer, Mumbai: price per NLB-hour (not NLCU). |
| `checkedAt` | — | The date you checked, e.g. `"2026-12-18"`. |

## Values found in AWS's public price list (Dec 18), waiting for a person to confirm

Read from AWS's own public price files for ap-south-1 (`https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/<AmazonEC2 | AmazonVPC | AWSELB>/current/ap-south-1/index.csv`),
EC2 file published 2026-12-17. They are **not in the price table yet**: compare them with the pages above, then copy them in.

| JSON field | USD |
|---|---|
| `t2.micro` | 0.0124 per hour |
| `t3.micro` | 0.0112 per hour |
| `t3.small` | 0.0224 per hour |
| `t4g.micro` | 0.0056 per hour |
| `t4g.small` | 0.0112 per hour |
| `ebs.gbMonth.gp3` | 0.0912 per GB-month |
| `ebs.gbMonth.gp2` | 0.114 per GB-month |
| `ebs.snapshotGbMonth` | 0.05 per GB-month |
| `publicIpv4.hourly` | 0.005 per hour |
| `natGateway.hourly` | 0.056 per hour |
| `loadBalancer.albHourly` | 0.0239 per hour |
| `loadBalancer.nlbHourly` | 0.0239 per hour |
| `checkedAt` | the date you confirm them |

With these, the demo project (t3.micro, public IP, 8 GiB + 1 GiB gp3) is estimated at about **$12.65 a month awake** and **$0.45 asleep** (9 GiB of snapshots, upper bound).

RDS (`rds.*`) is a stretch goal: fill it only if RDS support is attempted.

## Check your work
```
npm run check:prices
```
It lists every value still missing and exits with an error until they are all filled.
Then run `npm test` (one test checks the real table has no negative or non-numeric prices).

## Notes for the writeup and the UI
- Free tier and credits are **not** subtracted. Estimates show list price, labelled "estimated".
- Snapshot and AMI costs use the full volume size, so they are an upper bound (AWS only bills used blocks).
- Data transfer, NAT per-GB processing and load balancer capacity units are not estimated.
