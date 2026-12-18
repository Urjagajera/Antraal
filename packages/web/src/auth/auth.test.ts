import { describe, expect, it, vi } from 'vitest';
import { createHttpApi } from '../api/http';
import { passwordProblem } from '../pages/SignInPage';
import { authConfigFrom, signInErrorMessage } from './config';

const POOL = 'ap-south-1_AbCdEf123';
const CLIENT = '1h2j3k4l5m6n7o8p9q0r1s2t3u';

describe('authConfigFrom', () => {
  it('uses demo mode without an API URL, even if Cognito IDs are set', () => {
    expect(authConfigFrom({})).toEqual({ kind: 'none' });
    expect(authConfigFrom({ VITE_COGNITO_USER_POOL_ID: POOL, VITE_COGNITO_CLIENT_ID: CLIENT })).toEqual({ kind: 'none' });
  });
  it('requires Cognito when the real API is used', () => {
    expect(authConfigFrom({ VITE_API_URL: 'https://x.execute-api.ap-south-1.amazonaws.com', VITE_COGNITO_USER_POOL_ID: POOL, VITE_COGNITO_CLIENT_ID: CLIENT })).toEqual({
      kind: 'cognito', userPoolId: POOL, clientId: CLIENT,
    });
    expect(authConfigFrom({ VITE_API_URL: 'https://x' }).kind).toBe('misconfigured');
    expect(authConfigFrom({ VITE_API_URL: 'https://x', VITE_COGNITO_USER_POOL_ID: 'nope', VITE_COGNITO_CLIENT_ID: CLIENT }).kind).toBe('misconfigured');
    expect(authConfigFrom({ VITE_API_URL: 'https://x', VITE_COGNITO_USER_POOL_ID: POOL, VITE_COGNITO_CLIENT_ID: 'short' }).kind).toBe('misconfigured');
  });
});

describe('signInErrorMessage', () => {
  it('never reveals whether an email exists', () => {
    expect(signInErrorMessage({ code: 'UserNotFoundException' })).toBe(signInErrorMessage({ code: 'NotAuthorizedException', message: 'Incorrect username or password.' }));
  });
  it('explains lockouts, weak passwords and unknown errors', () => {
    expect(signInErrorMessage({ code: 'NotAuthorizedException', message: 'Password attempts exceeded' })).toContain('Too many');
    expect(signInErrorMessage({ code: 'InvalidPasswordException', message: 'Password does not conform to policy: Password must have symbol characters' })).toBe(
      'Password too weak: Password must have symbol characters',
    );
    expect(signInErrorMessage(new Error('boom'))).toBe('Sign-in failed. Please try again.');
  });
});

describe('passwordProblem', () => {
  it('matches the default Cognito policy', () => {
    expect(passwordProblem('short')).toMatch(/8/);
    expect(passwordProblem('alllowercase1!')).toMatch(/upper/);
    expect(passwordProblem('NoNumbers!!')).toMatch(/number/);
    expect(passwordProblem('NoSymbol123')).toMatch(/symbol/);
    expect(passwordProblem('Good-Pass123')).toBeNull();
  });
});

describe('HTTP API auth', () => {
  it('sends the access token and signs out on 401', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ projects: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{"message":"Unauthorized"}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const onUnauthorized = vi.fn();
    const api = createHttpApi('https://api.test/', async () => 'tok-123', onUnauthorized);

    await api.listProjects();
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.test/projects');
    expect(fetchMock.mock.calls[0]![1].headers.authorization).toBe('Bearer tok-123');

    await expect(api.listProjects()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('does not call the API at all without a token', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const onUnauthorized = vi.fn();
    await expect(createHttpApi('https://api.test', async () => null, onUnauthorized).listProjects()).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onUnauthorized).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
});
