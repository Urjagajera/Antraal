import type { ApiError } from '@antraal/core';
import { ApiRequestError, type AntraalApi } from './types';

/**
 * Talks to the deployed API Gateway (routes in @antraal/core API_ROUTES).
 * `getToken` returns the Cognito access token (auth/cognito.ts). A 401 calls
 * `onUnauthorized`, which sends the user back to the sign-in screen.
 */
export function createHttpApi(
  baseUrl: string,
  getToken: () => Promise<string | null>,
  onUnauthorized: () => void = () => {},
): AntraalApi {
  const root = baseUrl.replace(/\/+$/, '');

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const token = await getToken();
    if (!token) {
      onUnauthorized();
      throw new ApiRequestError('Please sign in again.', 401, 'unauthorized');
    }
    const res = await fetch(`${root}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        authorization: `Bearer ${token}`,
      },
      body: body !== undefined ? JSON.stringify(body) : null,
    });
    if (res.status === 401) {
      onUnauthorized();
      throw new ApiRequestError('Your sign-in expired. Please sign in again.', 401, 'unauthorized');
    }
    const text = await res.text();
    const data: unknown = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = (data as ApiError | null)?.error;
      throw new ApiRequestError(err?.message ?? `Request failed (${res.status})`, res.status, err?.code ?? 'internal');
    }
    return data as T;
  }

  const p = (id: string) => encodeURIComponent(id);
  return {
    mode: 'http',
    listProjects: () => call('GET', '/projects'),
    getProject: (projectId) => call('GET', `/projects/${p(projectId)}`),
    discover: (request) => call('POST', '/discovery', request),
    createProject: (request) => call('POST', '/projects', request),
    createPlan: (projectId) => call('POST', `/projects/${p(projectId)}/plans`, {}),
    getPlan: async (projectId, planId) =>
      (await call<{ plan: import('@antraal/core').Plan }>('GET', `/projects/${p(projectId)}/plans/${p(planId)}`)).plan,
    approvePlan: (projectId, planId) => call('POST', `/projects/${p(projectId)}/plans/${p(planId)}/approve`, {}),
    getProgress: (projectId) => call('GET', `/projects/${p(projectId)}/progress`),
    listAudit: (projectId, cursor) =>
      call('GET', `/projects/${p(projectId)}/audit${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
  };
}
