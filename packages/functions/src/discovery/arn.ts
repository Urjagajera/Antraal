/**
 * Turns an ARN (from the Resource Groups Tagging API) into a CloudFormation-style type
 * and the native ID the Describe* calls use. Unknown kinds keep the ARN as ID and get a
 * readable type, so they show up as "unsupported" instead of disappearing.
 */
export interface ParsedArn {
  awsType: string;
  resourceId: string;
  arn: string;
}

export function parseArn(arn: string): ParsedArn {
  // arn:partition:service:region:account:resource
  const parts = arn.split(':');
  const service = parts[2] ?? '';
  const resource = parts.slice(5).join(':');
  const [kind = '', ...rest] = resource.split(/[/:]/);
  const tail = rest.join('/');

  switch (service) {
    case 'ec2':
      if (kind === 'instance') return { awsType: 'AWS::EC2::Instance', resourceId: tail, arn };
      if (kind === 'volume') return { awsType: 'AWS::EC2::Volume', resourceId: tail, arn };
      if (kind === 'elastic-ip') return { awsType: 'AWS::EC2::EIP', resourceId: tail, arn };
      if (kind === 'natgateway') return { awsType: 'AWS::EC2::NatGateway', resourceId: tail, arn };
      break;
    case 'elasticloadbalancing':
      // loadbalancer/app/<name>/<id> (ALB), loadbalancer/net/... (NLB), loadbalancer/<name> (classic)
      if (kind === 'loadbalancer') {
        const isV2 = rest[0] === 'app' || rest[0] === 'net';
        return {
          awsType: isV2 ? 'AWS::ElasticLoadBalancingV2::LoadBalancer' : 'AWS::ElasticLoadBalancing::LoadBalancer',
          resourceId: arn,
          arn,
        };
      }
      break;
    case 'rds':
      if (kind === 'db') return { awsType: 'AWS::RDS::DBInstance', resourceId: tail, arn };
      break;
    case 'lambda':
      if (kind === 'function') return { awsType: 'AWS::Lambda::Function', resourceId: rest[0] ?? tail, arn };
      break;
    case 'dynamodb':
      if (kind === 'table' && !tail.includes('/')) return { awsType: 'AWS::DynamoDB::Table', resourceId: tail, arn };
      break;
    case 's3':
      if (resource && !resource.includes('/')) return { awsType: 'AWS::S3::Bucket', resourceId: resource, arn };
      break;
    case 'apigateway':
      // arn:aws:apigateway:region::/restapis/<id> or /apis/<id>
      if (resource.startsWith('/restapis/') && resource.split('/').length === 3) {
        return { awsType: 'AWS::ApiGateway::RestApi', resourceId: resource.split('/')[2]!, arn };
      }
      if (resource.startsWith('/apis/') && resource.split('/').length === 3) {
        return { awsType: 'AWS::ApiGatewayV2::Api', resourceId: resource.split('/')[2]!, arn };
      }
      break;
  }
  return { awsType: `${service}:${kind || 'resource'}`, resourceId: arn, arn };
}

/**
 * Builds the ARN for a resource found by ID (stack or CloudTrail), so its tags can be read
 * from the Tagging API. Returns null for types whose ARN can't be built from the ID alone.
 */
export function buildArn(awsType: string, resourceId: string, region: string, accountId: string): string | null {
  if (resourceId.startsWith('arn:')) return resourceId;
  switch (awsType) {
    case 'AWS::EC2::Instance':
      return `arn:aws:ec2:${region}:${accountId}:instance/${resourceId}`;
    case 'AWS::EC2::Volume':
      return `arn:aws:ec2:${region}:${accountId}:volume/${resourceId}`;
    case 'AWS::EC2::EIP':
      return resourceId.startsWith('eipalloc-') ? `arn:aws:ec2:${region}:${accountId}:elastic-ip/${resourceId}` : null;
    case 'AWS::EC2::NatGateway':
      return `arn:aws:ec2:${region}:${accountId}:natgateway/${resourceId}`;
    case 'AWS::RDS::DBInstance':
      return `arn:aws:rds:${region}:${accountId}:db:${resourceId}`;
    case 'AWS::Lambda::Function':
      return `arn:aws:lambda:${region}:${accountId}:function:${resourceId}`;
    case 'AWS::DynamoDB::Table':
      return `arn:aws:dynamodb:${region}:${accountId}:table/${resourceId}`;
    case 'AWS::S3::Bucket':
      return `arn:aws:s3:::${resourceId}`;
    case 'AWS::ApiGateway::RestApi':
      return `arn:aws:apigateway:${region}::/restapis/${resourceId}`;
    case 'AWS::ApiGatewayV2::Api':
      return `arn:aws:apigateway:${region}::/apis/${resourceId}`;
    default:
      return null;
  }
}

/** Account ID from a Lambda's own ARN (context.invokedFunctionArn). */
export function accountIdFromArn(arn: string): string {
  const id = arn.split(':')[4];
  if (!id || !/^\d{12}$/.test(id)) throw new Error(`No account ID in ARN: ${arn}`);
  return id;
}
