import { App } from 'aws-cdk-lib';
import { DEMO_STACK_NAME } from '../lib/constants';
import { AntraalDemoStack } from '../lib/demo-stack';

const app = new App();

// Region only, no account: the stack needs no lookups, so it synthesizes offline and
// deploys into whatever account the AWS CLI is logged in to.
new AntraalDemoStack(app, DEMO_STACK_NAME, {
  env: { region: 'ap-south-1' },
  description: 'Antraal demo: a typical student project (EC2 app, Elastic IP, leftover EBS, DynamoDB, Lambda)',
});
