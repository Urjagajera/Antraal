import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { SLEEP_STEP_LABEL, stepsForAction, type PlanAction, type ProgressResponse, type ResourceProgress, type SleepStep } from '@antraal/core';
import { api } from '../api';
import { SIMULATED_EXECUTION } from '../api/mock';
import { Card, Cost, ErrorBox, Loading, Mono, Notice, PageHeader, StatusBadge, cx } from '../components/ui';
import { WakeLink } from '../components/WakeLink';
import { ACTION_LABEL, TYPE_LABEL, sleepSummary, useAsync } from '../lib';

const POLL_MS = 2500;

/** Polls the progress API while the workflow runs. */
function useProgress(projectId: string) {
  const [data, setData] = useState<ProgressResponse | null>(null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const p = await api.getProgress(projectId);
        if (stopped) return;
        setData(p);
        setError(null);
        if (p.executionStatus === 'RUNNING') timer = setTimeout(tick, POLL_MS);
      } catch (e) {
        if (stopped) return;
        setError(e as Error);
        timer = setTimeout(tick, POLL_MS * 2);
      }
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [projectId]);

  return { data, error };
}

type StepState = 'done' | 'running' | 'failed' | 'waiting';

function stepStates(steps: SleepStep[], progress: ResourceProgress | undefined): StepState[] {
  if (!progress) return steps.map(() => 'waiting');
  const at = steps.indexOf(progress.step as SleepStep);
  return steps.map((_, i) => {
    if (at < 0) return 'waiting';
    if (i < at) return 'done';
    if (i > at) return 'waiting';
    if (progress.status === 'succeeded') return 'done';
    if (progress.status === 'failed') return 'failed';
    if (progress.status === 'running') return 'running';
    return 'waiting';
  });
}

export function ProgressPage() {
  const { projectId = '' } = useParams();
  const project = useAsync(() => api.getProject(projectId), [projectId]);
  const { data: progress, error } = useProgress(projectId);
  // The plan that was run, which is not always the newest one (a later dry run may exist).
  const activePlanId = project.data?.project.activePlanId ?? null;
  const activePlan = useAsync(() => (activePlanId ? api.getPlan(projectId, activePlanId) : Promise.resolve(null)), [projectId, activePlanId]);

  const finished = progress?.executionStatus !== 'RUNNING';
  // Refresh project and plan (status, costs) once the run ends.
  const reloadProject = project.reload;
  useEffect(() => {
    if (progress && finished) reloadProject();
  }, [progress?.executionStatus, finished, reloadProject]);

  if (project.loading && !project.data) return <Loading />;
  if (project.error || !project.data) return <ErrorBox error={project.error ?? new Error('Not found')} onRetry={project.reload} />;

  if (activePlan.loading && !activePlan.data) return <Loading />;
  if (activePlan.error) return <ErrorBox error={activePlan.error} onRetry={activePlan.reload} />;

  const { project: p, resources } = project.data;
  const plan = activePlan.data;
  const actions = (plan?.actions ?? []).filter((a) => stepsForAction(a.kind).length > 0);
  const byId = new Map(progress?.resources.map((r) => [r.resourceId, r]) ?? []);
  const doneCount = actions.filter((a) => byId.get(a.resourceId)?.status === 'succeeded').length;
  const summary = sleepSummary(progress?.executionStatus ?? null, progress?.projectStatus ?? p.status, doneCount, actions.length);
  const simulated = progress?.executionArn === SIMULATED_EXECUTION;
  const nameOf = (id: string) => resources.find((r) => r.resourceId === id)?.name ?? null;

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            Putting {p.name} to sleep <StatusBadge status={progress?.projectStatus ?? p.status} />
          </span>
        }
        subtitle={
          <>
            <Link to={`/projects/${projectId}`} className="hover:underline">
              Back to project
            </Link>{' '}
            ·{' '}
            <Link to={`/projects/${projectId}/audit`} className="hover:underline">
              Audit log
            </Link>
            {progress?.executionArn && !simulated && (
              <>
                {' '}
                · execution <Mono>{progress.executionArn.split(':').pop()}</Mono>
              </>
            )}
          </>
        }
      />

      {simulated && (
        <div className="mb-6">
          <Notice tone="amber" title="Simulated">
            Demo mode: these steps are simulated in your browser to show the screen. On AWS this page shows the real Step Functions run.
          </Notice>
        </div>
      )}
      {error && (
        <div className="mb-6">
          <ErrorBox error={error} />
        </div>
      )}

      {!progress && !error && <Loading label="Checking progress…" />}

      {progress && actions.length === 0 && (
        <Notice tone="deep">No sleep has been started for this project yet. Approve a sleep plan first.</Notice>
      )}

      {progress && actions.length > 0 && (
        <>
          <Card className="mb-6 p-5">
            <div className="flex items-baseline justify-between text-sm">
              <span className={cx('font-medium', summary.problem && 'text-danger')}>{summary.text}</span>
              <span className="tabular-nums text-muted">
                {doneCount} of {actions.length} resources
              </span>
            </div>
            <div className="mt-3 h-2 overflow-hidden rounded-full bg-line">
              <div
                className={cx('h-full rounded-full transition-all duration-700', summary.problem ? 'bg-danger' : 'bg-deep')}
                style={{ width: `${Math.max(4, Math.round((doneCount / actions.length) * 100))}%` }}
              />
            </div>
          </Card>

          <div className="space-y-3">
            {actions.map((a) => (
              <ResourceRow key={a.resourceId} action={a} name={nameOf(a.resourceId)} progress={byId.get(a.resourceId)} />
            ))}
          </div>

          {summary.ok && plan && (
            <Card className="mt-8 p-6">
              <h2 className="font-medium">{p.name} is asleep</h2>
              <p className="mt-1 text-sm text-muted">
                Estimated cost while asleep: <Cost value={plan.costAfter} />. Share the wake link instead of the old IP address:
              </p>
              <p className="mt-3 rounded-lg bg-paper px-4 py-3">
                <WakeLink projectId={p.projectId} />
              </p>
            </Card>
          )}
        </>
      )}
    </>
  );
}

function ResourceRow({ action, name, progress }: { action: PlanAction; name: string | null; progress: ResourceProgress | undefined }) {
  const steps = stepsForAction(action.kind);
  const states = stepStates(steps, progress);
  const failed = states.includes('failed');
  return (
    <Card className={cx('px-5 py-4', failed && 'border-danger/40')}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <span className="font-medium">{name ?? TYPE_LABEL[action.resourceType]}</span> <Mono>{action.resourceId}</Mono>
        </div>
        <span className="text-xs text-muted">{ACTION_LABEL[action.kind]}</span>
      </div>
      <ol className="mt-3 flex flex-wrap gap-2">
        {steps.map((s, i) => (
          <li
            key={s}
            className={cx(
              'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs',
              states[i] === 'done' && 'border-ok/30 bg-ok-soft text-ok',
              states[i] === 'running' && 'border-deep/30 bg-deep-soft text-deep',
              states[i] === 'failed' && 'border-danger/30 bg-danger-soft text-danger',
              states[i] === 'waiting' && 'border-line text-muted',
            )}
          >
            <StepIcon state={states[i]!} />
            {SLEEP_STEP_LABEL[s]}
          </li>
        ))}
      </ol>
      {progress?.message && <p className={cx('mt-2 text-xs', failed ? 'text-danger' : 'text-muted')}>{progress.message}</p>}
    </Card>
  );
}

function StepIcon({ state }: { state: StepState }) {
  if (state === 'done') return <span aria-label="done">✓</span>;
  if (state === 'failed') return <span aria-label="failed">✕</span>;
  if (state === 'running') return <span className="size-2.5 animate-spin rounded-full border-2 border-deep/30 border-t-deep" aria-label="running" />;
  return <span className="size-1.5 rounded-full bg-current opacity-50" aria-label="waiting" />;
}
