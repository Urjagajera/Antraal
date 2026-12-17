import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { ApiError } from '@antraal/core';

/** Thrown for bad input; becomes HTTP 400. */
export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

export function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  };
}

export function apiError(statusCode: number, code: ApiError['error']['code'], message: string): APIGatewayProxyStructuredResultV2 {
  const body: ApiError = { error: { code, message } };
  return json(statusCode, body);
}

/** Parses a JSON request body (API Gateway may base64-encode it). */
export function parseJsonBody(event: Pick<APIGatewayProxyEventV2, 'body' | 'isBase64Encoded'>): unknown {
  if (!event.body) throw new BadRequestError('Request body is required.');
  const text = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestError('Request body must be valid JSON.');
  }
}

/** Cognito user ID from the API Gateway JWT authorizer, for the audit log. */
export function callerId(event: APIGatewayProxyEventV2): string | null {
  const claims = (event.requestContext as { authorizer?: { jwt?: { claims?: Record<string, unknown> } } }).authorizer
    ?.jwt?.claims;
  const sub = claims?.['sub'];
  return typeof sub === 'string' ? `user:${sub}` : null;
}
