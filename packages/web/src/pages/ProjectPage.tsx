import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { canPlanSleep, canRetryWake, sumCosts } from '@antraal/core';
import { api } from '../api';
import { ResourceTable } from '../components/ResourceTable';
import { Button, Card, Cost, ErrorBox, EstimatedNote, Loading, Mono, Notice, PageHeader, StatusBadge } from '../components/ui';
import { WakeLink } from '../components/WakeLink';
import { useAsync } from '../lib';

export function ProjectPage() {
  const { projectId = '' } = useParams();
  const navigate = useNavigate();
  const { data, error, loading, reload } = useAsync(() => api.getProject(projectId), [projectId]);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<Error | null>(null);

  if (loading) return <Loading />;
  if (error || !data) return <ErrorBox error={error ?? new Error('Not found')} onRetry={reload} />;

  const { project, resources, latestPlan } = data;
  const awake = sumCosts(resources.filter((r) => r.category !== 'unsupported').map((r) => r.estMonthlyCost));

  async function makePlan() {
    setPlanning(true);
    setPlanError(null);
    try {
      const { plan } = await api.createPlan(projectId);
      navigate(`/projects/${projectId}/plans/${plan.planId}`);
    } catch (e) {
      setPlanError(e as Error);
      setPlanning(false);
    }
  }

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {project.name} <StatusBadge status={project.status} />
          </span>
        }
        subtitle={
          <>
            Wake link <WakeLink projectId={project.projectId} /> · app on {project.appScheme}, port {project.appPort}, path{' '}
            <Mono>{project.appPath}</Mono> · health check <Mono>{project.healthCheckPath}</Mono>
          </>
        }
        actions={
          <>
            <Link to={`/projects/${projectId}/audit`} className="text-sm font-medium text-muted hover:text-ink hover:underline">
              Audit log
            </Link>
            <Button onClick={makePlan} disabled={planning || !canPlanSleep(project)}>
              {planning ? 'Planning…' : 'Plan sleep (dry run)'}
            </Button>
          </>
        }
      />

      {project.errorMessage && (
        <div className="mb-6">
          <Notice tone="amber" title={project.status === 'sleeping' ? 'Asleep, with something left over' : 'Needs your attention'}>
            {project.errorMessage}
            {project.status === 'error' &&
              (canRetryWake(project) ? ' Open the wake link above and press “Try again”.' : ' You can plan a new sleep for what is still running.')}
          </Notice>
        </div>
      )}

      {planError && (
        <div className="mb-6">
          <ErrorBox error={planError} />
        </div>
      )}

      <div className="mb-8 grid gap-4 sm:grid-cols-3">
        <Card className="p-5">
          <div className="text-xs uppercase tracking-wide text-muted">Awake (est.)</div>
          <Cost value={awake} className="mt-1 block text-2xl font-semibold" />
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase tracking-wide text-muted">Asleep (est.)</div>
          {latestPlan ? (
            <Cost value={latestPlan.costAfter} className="mt-1 block text-2xl font-semibold" />
          ) : (
            <span className="mt-1 block text-sm text-muted">Plan a sleep to see it</span>
          )}
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase tracking-wide text-muted">Latest plan</div>
          {latestPlan ? (
            <>
              <Link to={`/projects/${projectId}/plans/${latestPlan.planId}`} className="mt-1 block text-sm font-medium hover:underline">
                {latestPlan.state === 'draft' ? 'Dry run, not approved' : `Plan ${latestPlan.state}`} →
              </Link>
              {latestPlan.state !== 'draft' && (
                <Link to={`/projects/${projectId}/progress`} className="mt-1 block text-sm text-muted hover:underline">
                  Sleep progress →
                </Link>
              )}
            </>
          ) : (
            <span className="mt-1 block text-sm text-muted">None yet</span>
          )}
        </Card>
      </div>

      <h2 className="mb-4 font-medium">Resources ({resources.length})</h2>
      <ResourceTable resources={resources} />
      <div className="mt-4">
        <EstimatedNote />
      </div>
    </>
  );
}
