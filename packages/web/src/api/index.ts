import { createHttpApi } from './http';
import { createMockApi } from './mock';
import type { AntraalApi } from './types';

export * from './types';

/**
 * VITE_API_URL set   -> real API (deployed by Krisha's CDK app).
 * VITE_API_URL unset -> mock mode: demo data in this browser, nothing touches AWS.
 */
const apiUrl = import.meta.env.VITE_API_URL as string | undefined;

// Sign-in (Cognito) is not built yet, so HTTP mode sends no token until it is.
export const api: AntraalApi = apiUrl ? createHttpApi(apiUrl, async () => null) : createMockApi();
