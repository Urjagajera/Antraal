import { Link, Outlet } from 'react-router-dom';
import { api } from '../api';

export function Layout() {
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
          <nav className="text-sm">
            <Link to="/" className="text-muted hover:text-ink">
              Projects
            </Link>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-6 py-10">
        <Outlet />
      </main>
      <footer className="mx-auto max-w-5xl px-6 pb-10 text-xs text-muted">
        Your project rests in the gap, and comes back when someone visits.
      </footer>
    </div>
  );
}
