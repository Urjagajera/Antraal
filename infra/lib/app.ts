import { Tags, type App } from 'aws-cdk-lib';
import { AntraalBudgetsStack } from './budgets-stack';
import { REGION, STACK_NAMES, SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE } from './config';
import { AntraalCoreStack } from './core-stack';
import { AntraalWebStack, type AntraalWebProps } from './web-stack';

export interface AntraalStacks {
  core: AntraalCoreStack;
  web: AntraalWebStack;
  budgets: AntraalBudgetsStack | null;
}

/**
 * Adds Antraal's stacks to `app`. Optional context (pass with -c, never commit):
 *   adminEmail   create the dashboard admin; Cognito emails a temporary password
 *   budgetEmail  also create AntraalBudgets with alerts at $1 and $5
 */
export function addAntraalStacks(app: App, options: Pick<AntraalWebProps, 'dashboardDir'> = {}): AntraalStacks {
  // Safety rule 4: discovery skips, and no workflow ever touches, anything with this tag.
  Tags.of(app).add(SYSTEM_TAG_KEY, SYSTEM_TAG_VALUE);

  // Region only, no account: no lookups needed, deploys into the account the AWS CLI uses.
  const env = { region: REGION };
  const context = (key: string): string | undefined => {
    const value = app.node.tryGetContext(key);
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };

  const core = new AntraalCoreStack(app, STACK_NAMES.core, {
    env,
    description: 'Antraal: API, Lambdas, DynamoDB, manifests bucket, Cognito',
    adminEmail: context('adminEmail'),
  });

  const web = new AntraalWebStack(app, STACK_NAMES.web, {
    env,
    description: 'Antraal: dashboard on S3 + CloudFront',
    ...options,
  });

  const budgetEmail = context('budgetEmail');
  const budgets = budgetEmail
    ? new AntraalBudgetsStack(app, STACK_NAMES.budgets, {
        env,
        description: 'Antraal: cost alerts at $1 and $5',
        email: budgetEmail,
      })
    : null;

  return { core, web, budgets };
}
