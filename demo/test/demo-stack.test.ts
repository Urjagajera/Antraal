import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { AntraalDemoStack, DEMO_TAG_KEY, DEMO_TAG_VALUE } from '../lib/demo-stack';
import { NODE_SHA256_X64, NODE_VERSION, USER_DATA_LIMIT_BYTES, guestbookUserData } from '../lib/user-data';

const template = Template.fromStack(new AntraalDemoStack(new App(), 'AntraalDemo', { env: { region: 'ap-south-1' } }));
const resources = template.toJSON().Resources as Record<string, { Type: string; Properties?: Record<string, unknown> }>;
const appFile = (name: string) => readFileSync(fileURLToPath(new URL(`../app/${name}`, import.meta.url)), 'utf8');

function renderUserData(tableName = 'AntraalDemo-NotesB0A1B2C3-ABCDEFGHIJKLMNOP') {
  return ['#!/bin/bash', ...guestbookUserData({ tableName, region: 'ap-south-1', serverSource: appFile('server.mjs'), packageJson: appFile('package.json') })].join('\n');
}

describe('AntraalDemo stack', () => {
  it('has exactly the resources the video needs', () => {
    template.resourceCountIs('AWS::EC2::Instance', 1);
    template.resourceCountIs('AWS::EC2::EIP', 1);
    template.resourceCountIs('AWS::EC2::Volume', 1);
    template.resourceCountIs('AWS::DynamoDB::Table', 1);
    // Only the digest function: no custom-resource Lambdas cluttering discovery.
    template.resourceCountIs('AWS::Lambda::Function', 1);
  });

  it('never creates anything that costs money while idle besides the intended pieces', () => {
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0);
    template.resourceCountIs('AWS::RDS::DBInstance', 0);
  });

  it('runs a free-tier sized instance with an 8 GiB gp3 root disk', () => {
    template.hasResourceProperties('AWS::EC2::Instance', {
      InstanceType: 't3.micro',
      BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } }],
    });
  });

  it('attaches the Elastic IP to the instance', () => {
    const instanceId = Object.keys(resources).find((k) => resources[k]!.Type === 'AWS::EC2::Instance');
    template.hasResourceProperties('AWS::EC2::EIP', { Domain: 'vpc', InstanceId: { Ref: instanceId } });
  });

  it('leaves the 1 GiB volume unattached (the orphaned leftover)', () => {
    template.hasResourceProperties('AWS::EC2::Volume', { Size: 1, VolumeType: 'gp3' });
    template.resourceCountIs('AWS::EC2::VolumeAttachment', 0);
    template.hasResource('AWS::EC2::Volume', { DeletionPolicy: 'Delete' });
  });

  it('uses an on-demand DynamoDB table that cdk destroy removes', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Delete',
      Properties: Match.objectLike({ BillingMode: 'PAY_PER_REQUEST' }),
    });
  });

  it('opens only HTTP port 80', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' }],
    });
  });

  it('tags every taggable demo resource for discovery, and never as an Antraal system resource', () => {
    for (const type of ['AWS::EC2::Instance', 'AWS::EC2::EIP', 'AWS::EC2::Volume', 'AWS::DynamoDB::Table', 'AWS::Lambda::Function']) {
      template.hasResourceProperties(type, { Tags: Match.arrayWith([{ Key: DEMO_TAG_KEY, Value: DEMO_TAG_VALUE }]) });
    }
    expect(JSON.stringify(template.toJSON())).not.toContain('antraal:system');
  });
});

describe('guestbook user data', () => {
  const script = renderUserData();

  it('stays under the 16 KB EC2 user data limit', () => {
    expect(Buffer.byteLength(script)).toBeLessThan(USER_DATA_LIMIT_BYTES - 512);
  });

  it('installs a pinned, checksum-verified Node.js', () => {
    expect(script).toContain(`https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz`);
    expect(script).toContain(`echo "${NODE_SHA256_X64}  /tmp/node.tar.xz" | sha256sum -c -`);
  });

  it('starts the app through systemd so it comes back on boot after a wake', () => {
    expect(script).toContain('WantedBy=multi-user.target');
    expect(script).toContain('systemctl enable guestbook.service');
    expect(script).toContain('Environment=TABLE_NAME=AntraalDemo-NotesB0A1B2C3-ABCDEFGHIJKLMNOP');
  });

  it('is valid bash', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'userdata-')), 'user-data.sh');
    writeFileSync(file, script);
    expect(() => execFileSync('bash', ['-n', file])).not.toThrow();
  });

  it('refuses app files that would break the heredoc', () => {
    expect(() =>
      guestbookUserData({ tableName: 't', region: 'r', serverSource: 'x\nGUESTBOOK_APP_EOF\n', packageJson: '{}' }),
    ).toThrow(/heredoc/);
  });
});
