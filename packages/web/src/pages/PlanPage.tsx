import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { BOOT_WARNING, type Plan, type PlanAction } from '@antraal/core';
import { api } from '../api';
import { Button, Card, Cost, ErrorBox, EstimatedNote, Loading, Mono, Notice, PageHeader, cx } from '../components/ui';
import { ACTION_LABEL, RESTORE_LABEL, TYPE_LABEL, useAsync } from '../lib';

const DESTRUCTIVE = new Set<PlanAction['kind']>(['ec2-image-and-terminate', 'ebs-snapshot-and-delete', 'eip-record-and-release', 'rds-snapshot-and-delete']);

export function PlanPage() {
  const { projectId = '', planId = '' } = useParams();
  const navigate = useNavigate();
  const project = useAsync(() => api.getProject(projectId), [projectId]);
  const planQuery = useAsync(() => api.getPlan(projectId, planId), [projectId, planId]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const current = plan ?? planQuery.data;
  if (planQuery.loading || project.loading) return <Loading />;
  if (planQuery.error || !current) return <ErrorBox error={planQuery.error ?? new Error('Plan not found')} onRetry={planQuery.reload} />;

  const otherWarnings = current.warnings.filter((w) => w !== BOOT_WARNING);
  const hasEc2 = current.actions.some((a) => a.kind === 'ec2-image-and-terminate');
  const changes = current.actions.filter((a) => DESTRUCTIVE.has(a.kind));

  async function approve() {
    setApproving(true);
    setError(null);
    try {
      const res = await api.approvePlan(projectId, planId);
      setPlan(res.plan);
      navigate(`/projects/${projectId}/progress`);
    } catch (e) {
      setError(e as Error);
    } finally {
      setApproving(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Sleep plan"
        subtitle={
          <>
            <Link to={`/projects/${projectId}`} className="hover:underline">
              {project.data?.project.name ?? projectId}
            </Link>{' '}
            · plan <Mono>{current.planId}</Mono>
          </>
        }
      />

      {current.state === 'draft' ? (
        <Notice tone="deep" title="Dry run">
          This is only a plan. Nothing has changed in AWS, and nothing will until you approve it below.
        </Notice>
      ) : (
        <Notice tone="deep" title={`Plan ${current.state}`}>
          Approved by <Mono>{current.approvedBy}</Mono> at {current.approvedAt && new Date(current.approvedAt).toLocaleString()}.
          {api.mode === 'mock' ? ' Demo mode: the sleep is only simulated in your browser.' : current.executionArn ? ' The sleep workflow has started.' : null}{' '}
          <Link to={`/projects/${projectId}/progress`} className="font-medium underline">
            See progress
          </Link>
        </Notice>
      )}

      <div className="my-8 grid gap-4 sm:grid-cols-3">
        <Card className="p-5">
          <div className="text-xs uppercase tracking-wide text-muted">Now (est.)</div>
          <Cost value={current.costBefore} className="mt-1 block text-2xl font-semibold" />
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase tracking-wide text-muted">While asleep (est.)</div>
          <Cost value={current.costAfter} className="mt-1 block text-2xl font-semibold" />
        </Card>
        <Card className="p-5">
          <div className="text-xs uppercase tracking-wide text-muted">Changes</div>
          <div className="mt-1 text-2xl font-semibold">{changes.length}</div>
          <div className="text-xs text-muted">resources deleted after their restore point is saved</div>
        </Card>
      </div>

      {hasEc2 && (
        <div className="mb-4">
          <Notice title="Your app must start on its own">{BOOT_WARNING}</Notice>
        </div>
      )}
      {otherWarnings.length > 0 && (
        <div className="mb-8">
          <Notice tone="deep">
            <ul className="list-disc space-y-1 pl-4">
              {otherWarnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </Notice>
        </div>
      )}

      <Card className="overflow-x-auto">
        <table className="w-full min-w-[44rem] text-sm">
          <thead>
            <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-muted">
              <th className="px-5 py-3 font-medium">Resource</th>
              <th className="px-5 py-3 font-medium">What Antraal will do</th>
              <th className="px-5 py-3 font-medium">Restore point</th>
              <th className="px-5 py-3 font-medium">Back on wake</th>
              <th className="px-5 py-3 text-right font-medium">Before → after (est.)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {current.actions.map((a) => (
              <tr key={a.resourceId} className="align-top">
                <td className="px-5 py-4">
                  <div className="font-medium">{TYPE_LABEL[a.resourceType]}</div>
                  <Mono>{a.resourceId}</Mono>
                </td>
                <td className="px-5 py-4">
                  <div className={cx('font-medium', DESTRUCTIVE.has(a.kind) ? 'text-ink' : 'text-muted')}>{ACTION_LABEL[a.kind]}</div>
                  <ul className="mt-1 space-y-0.5 text-xs text-muted">
                    {a.notes.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                </td>
                <td className="px-5 py-4">{RESTORE_LABEL[a.restorePoint]}</td>
                <td className="px-5 py-4">{a.restoredOnWake ? 'Yes' : <span className="text-muted">No</span>}</td>
                <td className="whitespace-nowrap px-5 py-4 text-right">
                  <Cost value={a.estCostBefore} suffix="" /> <span className="text-muted">→</span> <Cost value={a.estCostAfter} suffix="" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <div className="mt-4">
        <EstimatedNote />
      </div>

      {current.state === 'draft' && (
        <Card className="mt-8 p-6">
          <h2 className="font-medium">Approve this plan</h2>
          <p className="mt-1 text-sm text-muted">
            Antraal will only touch the {changes.length} resources marked above, and deletes each one only after its restore point is
            confirmed. Every step is written to the audit log.
          </p>
          <label className="mt-4 flex items-start gap-3 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 accent-deep" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
            <span>I understand the instance will be terminated and recreated from its AMI on wake, and the public IP will change.</span>
          </label>
          {error && (
            <div className="mt-4">
              <ErrorBox error={error} />
            </div>
          )}
          <Button className="mt-5 px-6 py-2.5" onClick={approve} disabled={!understood || approving || changes.length === 0}>
            {approving ? 'Approving…' : 'Approve and put to sleep'}
          </Button>
        </Card>
      )}
    </>
  );
}
