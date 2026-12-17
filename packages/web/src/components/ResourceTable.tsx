import type { Resource, ResourceCategory } from '@antraal/core';
import { CATEGORY_ORDER, CATEGORY_TITLE, TYPE_LABEL, resourceTitle } from '../lib';
import { Card, Cost, Mono, cx } from './ui';

type Row = Omit<Resource, 'projectId'>;

/** Resources grouped by category (CLAUDE.md §10.3). Optional checkboxes for the review step. */
export function ResourceTable({
  resources,
  selected,
  onToggle,
}: {
  resources: Row[];
  selected?: ReadonlySet<string>;
  onToggle?: (resourceId: string) => void;
}) {
  const groups = CATEGORY_ORDER.map((c) => [c, resources.filter((r) => r.category === c)] as const).filter(([, rs]) => rs.length > 0);
  if (groups.length === 0) return <p className="text-sm text-muted">No resources.</p>;

  return (
    <div className="space-y-6">
      {groups.map(([category, rows]) => (
        <Card key={category}>
          <GroupHeader category={category} count={rows.length} />
          <ul className="divide-y divide-line">
            {rows.map((r) => {
              const isOn = selected ? selected.has(r.resourceId) : true;
              return (
                <li key={r.resourceId} className={cx('flex items-center gap-4 px-5 py-3', !isOn && 'opacity-50')}>
                  {onToggle && (
                    <input
                      type="checkbox"
                      className="size-4 accent-deep"
                      checked={isOn}
                      onChange={() => onToggle(r.resourceId)}
                      aria-label={`Include ${resourceTitle(r)}`}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-medium">{resourceTitle(r)}</span>
                      {r.name && <Mono>{r.resourceId}</Mono>}
                    </div>
                    <div className="mt-0.5 text-xs text-muted">
                      {r.type === 'unsupported' ? r.awsType : TYPE_LABEL[r.type]}
                      {detailText(r) && <> · {detailText(r)}</>}
                      <> · found via {r.discoveredVia}</>
                    </div>
                  </div>
                  <Cost value={r.estMonthlyCost} className="text-sm" />
                </li>
              );
            })}
          </ul>
        </Card>
      ))}
    </div>
  );
}

function GroupHeader({ category, count }: { category: ResourceCategory; count: number }) {
  const dot = { supported: 'bg-deep', 'warn-only': 'bg-amber', 'near-zero': 'bg-ok', unsupported: 'bg-muted' }[category];
  return (
    <div className="flex items-center gap-2 border-b border-line px-5 py-3 text-sm font-medium">
      <span className={cx('size-2 rounded-full', dot)} aria-hidden />
      {CATEGORY_TITLE[category]}
      <span className="text-muted">({count})</span>
    </div>
  );
}

function detailText(r: Row): string | null {
  const d = r.details;
  switch (d.kind) {
    case 'ec2-instance':
      return `${d.instanceType}, ${d.state}${d.publicIp ? `, ${d.publicIp}` : ''}`;
    case 'ebs-volume':
      return `${d.sizeGiB} GiB ${d.volumeType}, ${d.attachedInstanceId ? `attached to ${d.attachedInstanceId}` : 'unattached'}`;
    case 'elastic-ip':
      return `${d.publicIp}${d.associatedInstanceId ? ` → ${d.associatedInstanceId}` : ', not associated'}`;
    case 'rds-instance':
      return `${d.instanceClass}, ${d.engine}`;
    default:
      return null;
  }
}
