# Sync — Krisha (all AWS tasks)

Owns: `infra/`, sleep + wake Step Functions workflows, `demo/`, AWS account setup, deploys, go/no-go spike, end-to-end runs, cost cleanup.
See `docs/ACTION_PLAN.md` §3–§4.

## Done
- (nothing yet)

## Changed in shared code
- Nothing yet.

## Need from Urja
- `packages/core` types (the contract) before wiring Lambdas into CDK.

## Deployed values (fill in after deploy)
- Region: ap-south-1
- API base URL:
- Cognito user pool ID:
- Cognito app client ID:
- Dashboard (CloudFront) URL:

## Next
- Install AWS CLI v2 + CDK, `aws configure`, `cdk bootstrap` in ap-south-1.
- AWS Budgets alarms at $1 and $5.
- Demo project stack + `docs/spike.md` runbook for the Dec 18 1 PM go/no-go.
