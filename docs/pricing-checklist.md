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
