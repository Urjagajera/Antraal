import { ManifestError, SafetyError } from '@antraal/core';

/** An expected, permanent problem (resource gone, wrong state). Never retried. */
export class WorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowError';
  }
}

/**
 * How many times Step Functions retries a step that hit a transient AWS error before the
 * step gives up and records a failure. Matches maxAttempts on the tasks in infra.
 */
export const MAX_STEP_RETRIES = 2;

const TRANSIENT_NAMES = new Set([
  'ThrottlingException',
  'Throttling',
  'RequestLimitExceeded',
  'TooManyRequestsException',
  'ProvisionedThroughputExceededException',
  'TransactionConflictException',
  'InternalError',
  'InternalFailure',
  'InternalServerError',
  'ServiceUnavailable',
  'Unavailable',
  'RequestTimeout',
  'RequestTimeoutException',
  'TimeoutError',
  'SlowDown',
]);
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

type AwsLikeError = {
  name?: string;
  code?: string;
  $retryable?: unknown;
  $metadata?: { httpStatusCode?: number };
};

/** True for errors worth retrying: throttling, AWS 5xx, network blips. */
export function isTransient(e: unknown): boolean {
  if (e instanceof WorkflowError || e instanceof SafetyError || e instanceof ManifestError) return false;
  const err = (e ?? {}) as AwsLikeError;
  return (
    err.$retryable !== undefined ||
    TRANSIENT_NAMES.has(err.name ?? '') ||
    TRANSIENT_CODES.has(err.code ?? '') ||
    (err.$metadata?.httpStatusCode ?? 0) >= 500
  );
}

/** A plain sentence for the audit log and the progress page. */
export function describeError(e: unknown): string {
  if (e instanceof WorkflowError || e instanceof SafetyError || e instanceof ManifestError) return e.message;
  const err = e as { name?: string; message?: string } | null;
  const message = err?.message || String(e);
  return err?.name && err.name !== 'Error' ? `${err.name}: ${message}` : message;
}

/** AWS "not found" errors for things that may already be gone (idempotent retries). */
export function isNotFound(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? '';
  return /NotFound$|\.NotFound$|NotFoundException$/.test(name) || name === 'NoSuchKey';
}
