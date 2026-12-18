import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { auth, onUnauthorized } from '../api';

export type AuthStatus =
  | { kind: 'off' } // demo mode: no sign-in
  | { kind: 'checking' }
  | { kind: 'signed-out'; reason: string | null }
  | { kind: 'new-password' }
  | { kind: 'signed-in'; email: string };

interface AuthValue {
  status: AuthStatus;
  signIn(email: string, password: string): Promise<void>;
  completeNewPassword(password: string): Promise<void>;
  signOut(): void;
}

const Ctx = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>(auth ? { kind: 'checking' } : { kind: 'off' });

  useEffect(() => {
    if (!auth) return;
    let live = true;
    auth.currentUser().then(
      (u) => live && setStatus(u ? { kind: 'signed-in', email: u.email } : { kind: 'signed-out', reason: null }),
      (e: Error) => live && setStatus({ kind: 'signed-out', reason: e.message }),
    );
    const off = onUnauthorized(() => {
      auth?.signOut();
      setStatus({ kind: 'signed-out', reason: 'Your sign-in expired. Please sign in again.' });
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    if (!auth) return;
    const res = await auth.signIn(email, password);
    setStatus(res.kind === 'signed-in' ? { kind: 'signed-in', email: res.email } : { kind: 'new-password' });
  }, []);

  const completeNewPassword = useCallback(async (password: string) => {
    if (!auth) return;
    const u = await auth.completeNewPassword(password);
    setStatus({ kind: 'signed-in', email: u.email });
  }, []);

  const signOut = useCallback(() => {
    auth?.signOut();
    setStatus({ kind: 'signed-out', reason: null });
  }, []);

  const value = useMemo(() => ({ status, signIn, completeNewPassword, signOut }), [status, signIn, completeNewPassword, signOut]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}
