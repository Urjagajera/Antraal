import { authConfigFrom } from '../auth/config';
import { createCognitoAuth, type CognitoAuth } from '../auth/cognito';
import { createHttpApi } from './http';
import { createMockApi } from './mock';
import type { AntraalApi } from './types';

export * from './types';

/**
 * VITE_API_URL unset -> mock mode: demo data in this browser, nothing touches AWS, no sign-in.
 * VITE_API_URL set   -> real API (Krisha's CDK app) with Cognito sign-in (see auth/config.ts).
 */
const env = import.meta.env as Record<string, string | undefined>;
export const authConfig = authConfigFrom(env);
/** API address, also the base of the public wake links; null in demo mode. */
export const apiUrl: string | null = env['VITE_API_URL']?.trim() || null;
export const auth: CognitoAuth | null =
  authConfig.kind === 'cognito' ? createCognitoAuth(authConfig.userPoolId, authConfig.clientId) : null;

/** Called when the API says the token is no longer accepted (HTTP 401). */
const unauthorizedListeners = new Set<() => void>();
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

export const api: AntraalApi =
  authConfig.kind === 'none'
    ? createMockApi()
    : createHttpApi(apiUrl!, async () => (auth ? auth.getAccessToken() : null), () =>
        unauthorizedListeners.forEach((l) => l()),
      );
