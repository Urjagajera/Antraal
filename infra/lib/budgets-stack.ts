import { Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import type { Construct } from 'constructs';

/** Email alerts at these actual monthly spends (USD), ACTION_PLAN §2. */
export const BUDGET_ALERTS_USD = [1, 5] as const;

export interface AntraalBudgetsProps extends StackProps {
  /** Where alerts go. Pass at deploy time (-c budgetEmail=...), never commit it. */
  email: string;
}

/**
 * One monthly cost budget for the whole account with email alerts at $1 and $5 actual spend,
 * plus a warning when AWS forecasts the month will pass $5. Separate stack, so it can be
 * deployed first (Day 1) and never gets in the way of the app stacks.
 */
export class AntraalBudgetsStack extends Stack {
  constructor(scope: Construct, id: string, props: AntraalBudgetsProps) {
    super(scope, id, props);
    const limit = Math.max(...BUDGET_ALERTS_USD);
    const subscribers = [{ subscriptionType: 'EMAIL', address: props.email }];

    new budgets.CfnBudget(this, 'Monthly', {
      budget: {
        budgetName: 'antraal-hackathon',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: limit, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        ...BUDGET_ALERTS_USD.map((usd) => ({
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: usd,
            thresholdType: 'ABSOLUTE_VALUE',
          },
          subscribers,
        })),
        {
          notification: {
            notificationType: 'FORECASTED',
            comparisonOperator: 'GREATER_THAN',
            threshold: limit,
            thresholdType: 'ABSOLUTE_VALUE',
          },
          subscribers,
        },
      ],
    });
  }
}
