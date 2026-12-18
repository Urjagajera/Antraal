import { useState, type FormEvent } from 'react';
import { signInErrorMessage } from '../auth/config';
import { useAuth } from '../auth/AuthContext';
import { Button, Card, Field, Notice, inputClass } from '../components/ui';

/** Cognito policy default: 8+ chars with upper, lower, number and symbol. Checked again by Cognito. */
export function passwordProblem(pw: string): string | null {
  if (pw.length < 8) return 'At least 8 characters.';
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw)) return 'Use both lower- and upper-case letters.';
  if (!/\d/.test(pw)) return 'Add a number.';
  if (!/[^A-Za-z0-9]/.test(pw)) return 'Add a symbol, e.g. ! or #.';
  return null;
}

export function SignInPage() {
  const { status } = useAuth();
  return (
    <div className="mx-auto max-w-sm py-10">
      <h1 className="text-2xl font-semibold tracking-tight">{status.kind === 'new-password' ? 'Choose a new password' : 'Sign in'}</h1>
      <p className="mt-1 text-sm text-muted">
        {status.kind === 'new-password'
          ? 'This is your first sign-in. Replace the temporary password with your own.'
          : 'Antraal has one admin account per deployment.'}
      </p>
      <Card className="mt-6 p-6">{status.kind === 'new-password' ? <NewPasswordForm /> : <SignInForm />}</Card>
    </div>
  );
}

function SignInForm() {
  const { status, signIn } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(email, password);
    } catch (err) {
      setError(signInErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {status.kind === 'signed-out' && status.reason && <Notice tone="amber">{status.reason}</Notice>}
      <Field label="Email">
        <input className={inputClass} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </Field>
      <Field label="Password">
        <input
          className={inputClass}
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" disabled={busy} className="w-full">
        {busy ? 'Signing in…' : 'Sign in'}
      </Button>
      <p className="text-xs text-muted">Forgot it? Whoever deployed Antraal can reset it in the Amazon Cognito console.</p>
    </form>
  );
}

function NewPasswordForm() {
  const { completeNewPassword, signOut } = useAuth();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = password ? passwordProblem(password) : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (passwordProblem(password)) return setError(passwordProblem(password));
    if (password !== confirm) return setError('The two passwords do not match.');
    setBusy(true);
    setError(null);
    try {
      await completeNewPassword(password);
    } catch (err) {
      setError(signInErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="New password" hint={problem ?? '8+ characters, upper and lower case, a number and a symbol.'}>
        <input className={inputClass} type="password" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Field label="Repeat it">
        <input className={inputClass} type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </Field>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" disabled={busy} className="w-full">
        {busy ? 'Saving…' : 'Save and sign in'}
      </Button>
      <button type="button" onClick={signOut} className="w-full text-center text-xs text-muted hover:underline">
        Cancel
      </button>
    </form>
  );
}
