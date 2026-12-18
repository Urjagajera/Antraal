import {
  AuthenticationDetails,
  CognitoUser,
  CognitoUserPool,
  type CognitoUserSession,
} from 'amazon-cognito-identity-js';

/**
 * Cognito sign-in for the single admin user (decision D4). SRP sign-in, so the password is
 * never sent to Cognito in plain text. Tokens are kept by the library in localStorage and
 * refreshed automatically with the refresh token. The API gets the *access* token.
 */
export type SignInResult = { kind: 'signed-in'; email: string } | { kind: 'new-password-required' };

export interface CognitoAuth {
  /** The signed-in user, refreshing tokens if needed; null if nobody is signed in. Rejects if Cognito cannot be reached. */
  currentUser(): Promise<{ email: string } | null>;
  signIn(email: string, password: string): Promise<SignInResult>;
  /** First sign-in with the temporary password from the admin: set a permanent one. */
  completeNewPassword(newPassword: string): Promise<{ email: string }>;
  /** Valid access token, or null if signed out. Rejects if Cognito cannot be reached. */
  getAccessToken(): Promise<string | null>;
  signOut(): void;
}

function emailOf(session: CognitoUserSession, fallback: string): string {
  const email = session.getIdToken().decodePayload()['email'];
  return typeof email === 'string' ? email : fallback;
}

/** Errors that say nothing about whether the session is still valid. */
const TEMPORARY = new Set(['NetworkError', 'TooManyRequestsException', 'InternalErrorException']);
export function isTemporary(e: unknown): boolean {
  return TEMPORARY.has((e as { code?: string } | null)?.code ?? '');
}

export function createCognitoAuth(userPoolId: string, clientId: string): CognitoAuth {
  const pool = new CognitoUserPool({ UserPoolId: userPoolId, ClientId: clientId });
  let pending: { user: CognitoUser; email: string } | null = null;

  function session(): Promise<CognitoUserSession | null> {
    const user = pool.getCurrentUser();
    if (!user) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      user.getSession((err: Error | null, s: CognitoUserSession | null) => {
        // A dropped connection is not a sign-out: the stored tokens are still good, so let the caller retry.
        if (isTemporary(err)) reject(new Error('Could not reach the sign-in service. Check your connection and try again.'));
        else resolve(err || !s?.isValid() ? null : s);
      });
    });
  }

  return {
    async currentUser() {
      const s = await session();
      return s ? { email: emailOf(s, pool.getCurrentUser()?.getUsername() ?? '') } : null;
    },

    signIn(email, password) {
      const username = email.trim();
      const user = new CognitoUser({ Username: username, Pool: pool });
      return new Promise((resolve, reject) => {
        user.authenticateUser(new AuthenticationDetails({ Username: username, Password: password }), {
          onSuccess: (s) => {
            pending = null;
            resolve({ kind: 'signed-in', email: emailOf(s, username) });
          },
          onFailure: reject,
          newPasswordRequired: () => {
            pending = { user, email: username };
            resolve({ kind: 'new-password-required' });
          },
        });
      });
    },

    completeNewPassword(newPassword) {
      const p = pending;
      if (!p) return Promise.reject(new Error('Sign in again first.'));
      return new Promise((resolve, reject) => {
        // No extra attributes: the admin user already has its email set.
        p.user.completeNewPasswordChallenge(newPassword, {}, {
          onSuccess: (s) => {
            pending = null;
            resolve({ email: emailOf(s, p.email) });
          },
          onFailure: reject,
        });
      });
    },

    async getAccessToken() {
      const s = await session();
      return s ? s.getAccessToken().getJwtToken() : null;
    },

    signOut() {
      pending = null;
      pool.getCurrentUser()?.signOut();
    },
  };
}
