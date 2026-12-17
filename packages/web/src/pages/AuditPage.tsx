import { Fragment, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { SLEEP_STEP_LABEL, type AuditEntry, type AuditResult } from '@antraal/core';
import { api } from '../api';
import { Button, Card, ErrorBox, Loading, Mono, PageHeader, cx } from '../components/ui';
import { useAsync } from '../lib';

const ACTION_TEXT: Record<string, string> = {
  CreateProject: 'Project created',
  CreatePlan: 'Sleep plan made (dry run)',
  ApprovePlan: 'Sleep plan approved',
  StartWake: 'Wake started',
  ...SLEEP_STEP_LABEL,
};

const RESULT_STYLE: Record<AuditResult, string> = {
  success: 'bg-ok-soft text-ok',
  failure: 'bg-danger-soft text-danger',
  skipped: 'bg-line text-muted',
};

function actorText(actor: string): string {
  if (actor.startsWith('user:')) return actor === 'user:mock' ? 'You (demo)' : 'Admin';
  if (actor === 'workflow:sleep') return 'Sleep workflow';
  if (actor === 'workflow:wake') return 'Wake workflow';
  if (actor === 'wake-link') return 'Wake link visit';
  return actor;
}

const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

/** CLAUDE.md §10.6: every action Antraal took for this project, newest first. */
export function AuditPage() {
  const { projectId = '' } = useParams();
  const project = useAsync(() => api.getProject(projectId), [projectId]);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'idle' | 'more'>('loading');
  const [error, setError] = useState<Error | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  async function load(from: string | null) {
    setState(from ? 'more' : 'loading');
    setError(null);
    try {
      const page = await api.listAudit(projectId, from);
      setEntries((prev) => (from ? [...prev, ...page.entries] : page.entries));
      setCursor(page.nextCursor);
    } catch (e) {
      setError(e as Error);
    } finally {
      setState('idle');
    }
  }

  useEffect(() => {
    void load(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const name = project.data?.project.name ?? 'Project';

  return (
    <>
      <PageHeader
        title={`Audit log: ${name}`}
        subtitle={
          <>
            <Link to={`/projects/${projectId}`} className="hover:underline">
              Back to project
            </Link>{' '}
            · Every action Antraal took, newest first. Entries cannot be edited.
          </>
        }
        actions={
          <Button variant="secondary" onClick={() => void load(null)} disabled={state !== 'idle'}>
            Refresh
          </Button>
        }
      />

      {error && (
        <div className="mb-6">
          <ErrorBox error={error} onRetry={() => void load(null)} />
        </div>
      )}
      {state === 'loading' && <Loading />}

      {state !== 'loading' && !error && entries.length === 0 && <p className="text-sm text-muted">Nothing has happened yet.</p>}

      {state !== 'loading' && entries.length > 0 && (
        <Card className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line text-xs uppercase tracking-wide text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">When</th>
                <th className="px-4 py-3 font-medium">Who</th>
                <th className="px-4 py-3 font-medium">What</th>
                <th className="px-4 py-3 font-medium">Resource</th>
                <th className="px-4 py-3 font-medium">Result</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => {
                const id = `${e.timestamp}#${e.auditId}`;
                const hasMore = e.details !== null || e.before !== null || e.after !== null;
                const expanded = open === id;
                return (
                  <Fragment key={id}>
                    <tr className="border-b border-line/60 last:border-0">
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums text-muted">{time.format(new Date(e.timestamp))}</td>
                      <td className="px-4 py-3">{actorText(e.actor)}</td>
                      <td className="px-4 py-3">{ACTION_TEXT[e.action] ?? e.action}</td>
                      <td className="px-4 py-3">{e.resourceId ? <Mono>{e.resourceId}</Mono> : <span className="text-muted">—</span>}</td>
                      <td className="px-4 py-3">
                        <span className={cx('rounded-full px-2 py-0.5 text-xs font-medium', RESULT_STYLE[e.result])}>{e.result}</span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {hasMore && (
                          <button className="text-xs font-medium text-deep hover:underline" onClick={() => setOpen(expanded ? null : id)} aria-expanded={expanded}>
                            {expanded ? 'Hide' : 'Details'}
                          </button>
                        )}
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="border-b border-line/60 bg-paper/60">
                        <td colSpan={6} className="px-4 py-3 text-xs">
                          {e.details && <p className={cx('mb-2', e.result === 'failure' ? 'text-danger' : 'text-ink/80')}>{e.details}</p>}
                          <div className="grid gap-3 sm:grid-cols-2">
                            <JsonBlock label="Before" value={e.before} />
                            <JsonBlock label="After" value={e.after} />
                          </div>
                          <p className="mt-2 text-muted">
                            Raw action <Mono>{e.action}</Mono> · actor <Mono>{e.actor}</Mono>
                          </p>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}

      {cursor && state !== 'loading' && (
        <div className="mt-4">
          <Button variant="secondary" onClick={() => void load(cursor)} disabled={state === 'more'}>
            {state === 'more' ? 'Loading…' : 'Load older entries'}
          </Button>
        </div>
      )}
    </>
  );
}

function JsonBlock({ label, value }: { label: string; value: unknown }) {
  return (
    <div>
      <div className="mb-1 font-medium text-muted">{label}</div>
      {value === null || value === undefined ? (
        <span className="text-muted">—</span>
      ) : (
        <pre className="overflow-x-auto rounded-md border border-line bg-card p-2 font-mono text-[0.75rem]">{JSON.stringify(value, null, 2)}</pre>
      )}
    </div>
  );
}
