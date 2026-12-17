import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, RemovalPolicy, Size, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';
import { guestbookUserData } from './user-data';

/** Every demo resource carries this tag, so discovery can find the project by tag too. */
export const DEMO_TAG_KEY = 'project';
export const DEMO_TAG_VALUE = 'antraal-demo';

/** What to enter in Antraal's "create project" form for this app. */
export const DEMO_APP_PORT = 80;
export const DEMO_HEALTH_CHECK_PATH = '/health';

function appFile(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../app/${name}`, import.meta.url)), 'utf8');
}

/**
 * Small Lambda that counts the guestbook notes. It exists so the video can show Antraal
 * leaving serverless pieces alone ("already near ₹0 when idle").
 */
const DIGEST_SOURCE = `
const { DynamoDBClient, QueryCommand } = require('@aws-sdk/client-dynamodb');
const db = new DynamoDBClient({});
exports.handler = async () => {
  const res = await db.send(new QueryCommand({
    TableName: process.env.TABLE_NAME,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': { S: 'note' } },
    Select: 'COUNT',
  }));
  return { notes: res.Count ?? 0, checkedAt: new Date().toISOString() };
};
`;

/**
 * The demo "student project" (CLAUDE.md §12). Deployed on its own, outside Antraal,
 * and never tagged antraal:system, because Antraal is supposed to find and sleep it.
 */
export class AntraalDemoStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    Tags.of(this).add(DEMO_TAG_KEY, DEMO_TAG_VALUE);

    // Own VPC so the demo is easy to tear down. Public subnet only: no NAT Gateway cost.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
      // The default (true) adds a custom-resource Lambda, which would clutter discovery.
      restrictDefaultSecurityGroup: false,
    });
    const subnet = vpc.publicSubnets[0]!;

    // Classic Table (not TableV2): it maps to AWS::DynamoDB::Table, which discovery knows.
    const table = new dynamodb.Table(this, 'Notes', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const sg = new ec2.SecurityGroup(this, 'AppSg', {
      vpc,
      description: 'Campus Guestbook: HTTP from anywhere',
      allowAllOutbound: true,
    });
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(DEMO_APP_PORT), 'HTTP');

    // Session Manager instead of SSH: no key pair, no port 22.
    const role = new iam.Role(this, 'AppRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    table.grantReadWriteData(role);

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      ...guestbookUserData({
        tableName: table.tableName,
        region: this.region,
        serverSource: appFile('server.mjs'),
        packageJson: appFile('package.json'),
        port: DEMO_APP_PORT,
      }),
    );

    // Amazon Linux 2023 AMIs default to IMDSv2-only, and the app uses IMDSv2 tokens.
    const instance = new ec2.Instance(this, 'AppServer', {
      vpc,
      vpcSubnets: { subnets: [subnet] },
      securityGroup: sg,
      role,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.X86_64 }),
      userData,
      userDataCausesReplacement: true,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(8, { volumeType: ec2.EbsDeviceVolumeType.GP3, deleteOnTermination: true }),
        },
      ],
    });
    Tags.of(instance).add('Name', 'campus-guestbook');

    // The "I'll release it later" Elastic IP.
    const eip = new ec2.CfnEIP(this, 'AppEip', { domain: 'vpc', instanceId: instance.instanceId });

    // The forgotten leftover: created once, never attached, still billed every month.
    const leftover = new ec2.Volume(this, 'LeftoverVolume', {
      availabilityZone: subnet.availabilityZone,
      size: Size.gibibytes(1),
      volumeType: ec2.EbsDeviceVolumeType.GP3,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    Tags.of(leftover).add('Name', 'old-dataset');

    const digest = new lambda.Function(this, 'NotesDigest', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(DIGEST_SOURCE),
      environment: { TABLE_NAME: table.tableName },
      memorySize: 128,
      timeout: Duration.seconds(10),
      description: 'Counts guestbook notes (Antraal demo)',
    });
    table.grantReadData(digest);

    new CfnOutput(this, 'AppUrl', { value: `http://${eip.attrPublicIp}/` });
    new CfnOutput(this, 'HealthCheck', { value: `port ${DEMO_APP_PORT}, path ${DEMO_HEALTH_CHECK_PATH}` });
    new CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new CfnOutput(this, 'ElasticIp', { value: eip.attrPublicIp });
    new CfnOutput(this, 'ElasticIpAllocationId', { value: eip.attrAllocationId });
    new CfnOutput(this, 'LeftoverVolumeId', { value: leftover.volumeId });
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'DigestFunctionName', { value: digest.functionName });
    new CfnOutput(this, 'DiscoveryTag', { value: `${DEMO_TAG_KEY}=${DEMO_TAG_VALUE}` });
  }
}
