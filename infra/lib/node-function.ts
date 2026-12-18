import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

export interface AntraalFunctionProps extends Pick<lambda.FunctionProps, 'description' | 'timeout' | 'memorySize' | 'environment'> {
  /** Absolute path of the TypeScript file that exports `handler`. */
  entry: string;
}

/**
 * Every Antraal Lambda is built the same way: Node 22 on arm64 (cheaper per ms), bundled by
 * esbuild with source maps, logs kept two weeks instead of forever.
 */
export function antraalFunction(scope: Construct, id: string, props: AntraalFunctionProps): NodejsFunction {
  const logGroup = new logs.LogGroup(scope, `${id}Logs`, {
    retention: logs.RetentionDays.TWO_WEEKS,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  return new NodejsFunction(scope, id, {
    entry: props.entry,
    handler: 'handler',
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    memorySize: props.memorySize ?? 256,
    timeout: props.timeout ?? Duration.seconds(15),
    description: props.description,
    logGroup,
    environment: { NODE_OPTIONS: '--enable-source-maps', ...props.environment },
    bundling: {
      target: 'node22',
      minify: true,
      sourceMap: true,
      logLevel: LogLevel.WARNING,
      // The Node 22 runtime ships AWS SDK v3, so it is not bundled (the default).
    },
  });
}
