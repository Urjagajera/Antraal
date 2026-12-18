# infra: the CDK app that deploys Antraal

Everything Antraal itself needs, in `ap-south-1`. Every resource is tagged
`antraal:system=true`, so Antraal's own discovery skips it and no workflow ever touches it
(safety rule 4).

| Stack | What's in it |
|---|---|
| `AntraalCore` | DynamoDB table `antraal`, S3 bucket for manifests, Cognito user pool (one admin), HTTP API with the discovery / projects / planner / wake-link Lambdas from `packages/functions`. Later: the SleepProject and WakeProject Step Functions workflows. |
| `AntraalWeb` | Private S3 bucket + CloudFront for the dashboard build (`packages/web/dist`). |
| `AntraalBudgets` | One AWS Budget with email alerts at $1 and $5. |

Work in progress: stacks, tests and the deploy steps land in the next commits.
