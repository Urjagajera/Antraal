import { Link } from 'react-router-dom';
import { api } from '../api';
import { Card, Cost, ErrorBox, EstimatedNote, Loading, PageHeader, StatusBadge } from '../components/ui';
import { WakeLink } from '../components/WakeLink';
import { useAsync } from '../lib';

export function ProjectsPage() {
  const { data, error, loading, reload } = useAsync(() => api.listProjects(), []);

  return (
    <>
      <PageHeader
        title="Projects"
        subtitle="Each project can be put to sleep at near ₹0 and woken from its link."
        actions={
          <Link to="/projects/new" className="rounded-lg bg-deep px-4 py-2 text-sm font-medium text-paper hover:bg-deep/90">
            New project
          </Link>
        }
      />

      {loading && <Loading />}
      {error && <ErrorBox error={error} onRetry={reload} />}

      {data && data.projects.length === 0 && (
        <Card className="px-8 py-14 text-center">
          <h2 className="text-lg font-medium">No projects yet</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-muted">
            Point Antraal at a CloudFormation stack, a tag, or the time window of your hackathon. It finds the
            resources, shows what they cost, and plans how to put them to sleep. Nothing changes until you approve.
          </p>
          <Link to="/projects/new" className="mt-6 inline-block rounded-lg bg-deep px-4 py-2 text-sm font-medium text-paper">
            Find a project
          </Link>
        </Card>
      )}

      {data && data.projects.length > 0 && (
        <>
          <Card className="overflow-x-auto">
            <table className="w-full min-w-[44rem] text-sm">
              <thead>
                <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-muted">
                  <th className="px-5 py-3 font-medium">Project</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 text-right font-medium">Awake (est.)</th>
                  <th className="px-5 py-3 text-right font-medium">Asleep (est.)</th>
                  <th className="px-5 py-3 font-medium">Wake link</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.projects.map((p) => (
                  <tr key={p.projectId} className="hover:bg-paper/60">
                    <td className="px-5 py-4">
                      <Link to={`/projects/${p.projectId}`} className="font-medium hover:underline">
                        {p.name}
                      </Link>
                    </td>
                    <td className="px-5 py-4">
                      <StatusBadge status={p.status} />
                    </td>
                    <td className="px-5 py-4 text-right">
                      <Cost value={p.estMonthlyCostAwake} />
                    </td>
                    <td className="px-5 py-4 text-right">
                      <Cost value={p.estMonthlyCostAsleep} />
                    </td>
                    <td className="px-5 py-4">
                      <WakeLink projectId={p.projectId} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <div className="mt-4">
            <EstimatedNote />
          </div>
        </>
      )}
    </>
  );
}
