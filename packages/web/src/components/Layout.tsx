import { Link, Outlet } from 'react-router-dom';
import { api, authConfig } from '../api';
import { useAuth } from '../auth/AuthContext';
import { SignInPage } from '../pages/SignInPage';
import { Loading, Mono, Notice } from './ui';

export function Layout() {
  const { status, signOut } = useAuth();

  let body = <Outlet />;
  if (authConfig.kind === 'misconfigured') body = <ConfigError problem={authConfig.problem} />;
  else if (status.kind === 'checking') body = <Loading label="Checking sign-in…" />;
  else if (status.kind === 'signed-out' || status.kind === 'new-password') body = <SignInPage />;

  return (
    <div className="min-h-screen">
      {api.mode === 'mock' && (
        <div className="bg-deep px-4 py-1.5 text-center text-xs text-paper/90">
          Demo mode — sample data in this browser only. Nothing here touches AWS.
        </div>
      )}
      <header className="border-b border-line">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <Link to="/" className="flex items-center gap-2.5">
            <img src="/favicon.svg" alt="" className="size-7" />
            <span className="text-lg font-semibold tracking-tight">Antraal</span>
            <span className="hidden text-sm text-muted sm:inline">अंतराल</span>
          </Link>
          {(status.kind === 'off' || status.kind === 'signed-in') && authConfig.kind !== 'misconfigured' && (
            <nav className="flex items-center gap-4 text-sm">
              <Link to="/" className="text-muted hover:text-ink">
                Projects
              </Link>
              {status.kind === 'signed-in' && (
                <>
                  <span className="hidden text-muted sm:inline">{status.email}</span>
                  <button onClick={signOut} className="font-medium text-muted hover:text-ink">
                    Sign out
                  </button>
                </>
              )}
            </nav>
          )}
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-6 py-10">{body}</main>
      <footer className="mx-auto max-w-5xl px-6 pb-10 text-xs text-muted">
        Your project rests in the gap, and comes back when someone visits.
      </footer>
    </div>
  );
}

function ConfigError({ problem }: { problem: string }) {
  return (
    <div className="mx-auto max-w-xl">
      <Notice tone="danger" title="This dashboard build is not configured correctly">
        <p>{problem}</p>
        <p className="mt-2">
          Rebuild with <Mono>VITE_API_URL</Mono>, <Mono>VITE_COGNITO_USER_POOL_ID</Mono> and <Mono>VITE_COGNITO_CLIENT_ID</Mono> from the
          AntraalCore stack outputs, or leave all three unset for demo mode.
        </p>
      </Notice>
    </div>
  );
}
