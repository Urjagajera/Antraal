/**
 * Which sign-in the dashboard uses, from build-time env vars:
 *
 *   VITE_API_URL unset                                  -> demo mode, no sign-in (nothing touches AWS)
 *   VITE_API_URL + VITE_COGNITO_USER_POOL_ID + VITE_COGNITO_CLIENT_ID -> Cognito sign-in required
 *   VITE_API_URL set but Cognito IDs missing or invalid -> a configuration error screen
 *     (never call the real API without a token)
 */
export type AuthConfig =
  | { kind: 'none' }
  | { kind: 'cognito'; userPoolId: string; clientId: string }
  | { kind: 'misconfigured'; problem: string };

const POOL_ID = /^[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+$/;
const CLIENT_ID = /^[a-z0-9]{20,128}$/;

export function authConfigFrom(env: Record<string, string | undefined>): AuthConfig {
  const apiUrl = env['VITE_API_URL']?.trim();
  const userPoolId = env['VITE_COGNITO_USER_POOL_ID']?.trim();
  const clientId = env['VITE_COGNITO_CLIENT_ID']?.trim();
  if (!apiUrl) return { kind: 'none' };
  if (!userPoolId || !clientId) {
    return { kind: 'misconfigured', problem: 'VITE_API_URL is set, but VITE_COGNITO_USER_POOL_ID and VITE_COGNITO_CLIENT_ID are not.' };
  }
  if (!POOL_ID.test(userPoolId)) return { kind: 'misconfigured', problem: `VITE_COGNITO_USER_POOL_ID "${userPoolId}" does not look like a user pool ID (e.g. ap-south-1_AbC123).` };
  if (!CLIENT_ID.test(clientId)) return { kind: 'misconfigured', problem: 'VITE_COGNITO_CLIENT_ID does not look like an app client ID.' };
  return { kind: 'cognito', userPoolId, clientId };
}

/** Plain-language message for a Cognito error. Never says whether an email exists. */
export function signInErrorMessage(e: unknown): string {
  const err = e as { code?: string; name?: string; message?: string } | null;
  switch (err?.code ?? err?.name) {
    case 'NotAuthorizedException':
      return err?.message?.includes('attempts exceeded')
        ? 'Too many wrong attempts. Wait a few minutes and try again.'
        : 'Wrong email or password.';
    case 'UserNotFoundException':
      return 'Wrong email or password.';
    case 'PasswordResetRequiredException':
      return 'This password must be reset. Ask whoever deployed Antraal to reset it in the Cognito console.';
    case 'UserNotConfirmedException':
      return 'This account is not confirmed yet.';
    case 'InvalidPasswordException':
      return err?.message?.replace(/^Password does not conform to policy: /, 'Password too weak: ') ?? 'That password is not allowed.';
    case 'LimitExceededException':
    case 'TooManyRequestsException':
      return 'Too many attempts. Wait a few minutes and try again.';
    case 'NetworkError':
      return 'Could not reach the sign-in service. Check your connection.';
    default:
      return 'Sign-in failed. Please try again.';
  }
}
