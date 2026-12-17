import { useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { sumCosts, type DiscoveryResponse, type DiscoverySource } from '@antraal/core';
import { api } from '../api';
import { ResourceTable } from '../components/ResourceTable';
import { Button, Card, Cost, ErrorBox, EstimatedNote, Field, Notice, PageHeader, inputClass } from '../components/ui';

type Mode = DiscoverySource['mode'];

const MODES: Array<{ mode: Mode; title: string; hint: string }> = [
  { mode: 'stack', title: 'CloudFormation stack', hint: 'Built with CDK, SAM or CloudFormation' },
  { mode: 'tag', title: 'Tag', hint: 'Every resource with one tag, e.g. project = notes' },
  { mode: 'cloudtrail', title: 'Time window', hint: 'Everything created between two dates (last 90 days)' },
];

/** datetime-local value for N days ago, in the browser's time zone. */
function localInput(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

export function NewProjectPage() {
  const navigate = useNavigate();
  const [modes, setModes] = useState<Set<Mode>>(new Set(['stack']));
  const [stackName, setStackName] = useState('');
  const [tagKey, setTagKey] = useState('');
  const [tagValue, setTagValue] = useState('');
  const [start, setStart] = useState(localInput(4));
  const [end, setEnd] = useState(localInput(0));

  const [name, setName] = useState('');
  const [appScheme, setAppScheme] = useState<'http' | 'https'>('http');
  const [appPort, setAppPort] = useState(80);
  const [appPath, setAppPath] = useState('/');
  const [healthPath, setHealthPath] = useState('/');

  const [result, setResult] = useState<DiscoveryResponse | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<'discover' | 'create' | null>(null);
  const [error, setError] = useState<Error | null>(null);

  const toggleMode = (m: Mode) =>
    setModes((prev) => {
      const next = new Set(prev);
      if (next.has(m)) next.delete(m);
      else next.add(m);
      return next;
    });

  function sources(): DiscoverySource[] {
    const out: DiscoverySource[] = [];
    if (modes.has('stack')) out.push({ mode: 'stack', stackName: stackName.trim() });
    if (modes.has('tag')) out.push({ mode: 'tag', tagKey: tagKey.trim(), tagValue: tagValue.trim() });
    if (modes.has('cloudtrail')) {
      out.push({ mode: 'cloudtrail', startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() });
    }
    return out;
  }

  async function runDiscovery(e: FormEvent) {
    e.preventDefault();
    setBusy('discover');
    setError(null);
    try {
      const r = await api.discover({ sources: sources() });
      setResult(r);
      // Pre-select everything except unsupported resources.
      setSelected(new Set(r.resources.filter((x) => x.category !== 'unsupported').map((x) => x.resourceId)));
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(null);
    }
  }

  const kept = useMemo(() => result?.resources.filter((r) => selected.has(r.resourceId)) ?? [], [result, selected]);

  async function create() {
    setBusy('create');
    setError(null);
    try {
      const { projectId } = await api.createProject({
        name,
        appScheme,
        appPort,
        appPath,
        healthCheckPort: appPort,
        healthCheckPath: healthPath,
        resources: kept,
      });
      navigate(`/projects/${projectId}`);
    } catch (err) {
      setError(err as Error);
      setBusy(null);
    }
  }

  const sourcesValid =
    modes.size > 0 &&
    (!modes.has('stack') || stackName.trim()) &&
    (!modes.has('tag') || (tagKey.trim() && tagValue.trim())) &&
    (!modes.has('cloudtrail') || (start && end && start < end));

  return (
    <>
      <PageHeader title="New project" subtitle="Find the resources that belong to one project. This only reads from AWS." />

      <form onSubmit={runDiscovery} className="space-y-6">
        <Card className="p-6">
          <h2 className="font-medium">1. Where is the project?</h2>
          <p className="mt-1 text-sm text-muted">Pick one or more. Results are combined.</p>
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            {MODES.map((m) => (
              <button
                type="button"
                key={m.mode}
                onClick={() => toggleMode(m.mode)}
                aria-pressed={modes.has(m.mode)}
                className={`rounded-lg border p-4 text-left transition-colors ${
                  modes.has(m.mode) ? 'border-deep bg-deep-soft' : 'border-line hover:border-deep/40'
                }`}
              >
                <span className="block text-sm font-medium">{m.title}</span>
                <span className="mt-1 block text-xs text-muted">{m.hint}</span>
              </button>
            ))}
          </div>

          <div className="mt-6 space-y-4">
            {modes.has('stack') && (
              <Field label="Stack name">
                <input className={inputClass} value={stackName} onChange={(e) => setStackName(e.target.value)} placeholder="NotesAppStack" />
              </Field>
            )}
            {modes.has('tag') && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Tag key">
                  <input className={inputClass} value={tagKey} onChange={(e) => setTagKey(e.target.value)} placeholder="project" />
                </Field>
                <Field label="Tag value">
                  <input className={inputClass} value={tagValue} onChange={(e) => setTagValue(e.target.value)} placeholder="notes" />
                </Field>
              </div>
            )}
            {modes.has('cloudtrail') && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Created from" hint="CloudTrail keeps the last 90 days">
                  <input type="datetime-local" className={inputClass} value={start} onChange={(e) => setStart(e.target.value)} />
                </Field>
                <Field label="Created until">
                  <input type="datetime-local" className={inputClass} value={end} onChange={(e) => setEnd(e.target.value)} />
                </Field>
              </div>
            )}
          </div>

          <div className="mt-6 flex items-center gap-3">
            <Button type="submit" disabled={!sourcesValid || busy !== null}>
              {busy === 'discover' ? 'Searching…' : result ? 'Search again' : 'Find resources'}
            </Button>
            <span className="text-xs text-muted">Read-only. Nothing is changed.</span>
          </div>
        </Card>
      </form>

      {error && (
        <div className="mt-6">
          <ErrorBox error={error} />
        </div>
      )}

      {result && (
        <div className="mt-10 space-y-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="font-medium">2. Review what was found</h2>
              <p className="mt-1 text-sm text-muted">Untick anything that is not part of this project.</p>
            </div>
            <div className="text-right text-sm">
              <div className="text-muted">Selected, awake (est.)</div>
              <Cost value={sumCosts(kept.filter((r) => r.category !== 'unsupported').map((r) => r.estMonthlyCost))} className="text-lg font-semibold" />
            </div>
          </div>

          {result.warnings.length > 0 && (
            <Notice tone="deep">
              <ul className="list-disc space-y-1 pl-4">
                {result.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Notice>
          )}
          {result.skippedSystemResourceCount > 0 && (
            <Notice tone="deep">
              {result.skippedSystemResourceCount} of Antraal's own resources were found and left out. Antraal never touches itself.
            </Notice>
          )}

          <ResourceTable
            resources={result.resources}
            selected={selected}
            onToggle={(id) =>
              setSelected((prev) => {
                const next = new Set(prev);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
          />
          <EstimatedNote />

          <Card className="p-6">
            <h2 className="font-medium">3. Name it and say where the app answers</h2>
            <p className="mt-1 text-sm text-muted">
              After waking, Antraal checks the app on the new address before sending visitors there.
            </p>
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <Field label="Project name">
                <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Notes app (Winter Hacks)" />
              </Field>
              <div className="grid grid-cols-[7rem_1fr] gap-3">
                <Field label="Scheme">
                  <select className={inputClass} value={appScheme} onChange={(e) => setAppScheme(e.target.value as 'http' | 'https')}>
                    <option value="http">http</option>
                    <option value="https">https</option>
                  </select>
                </Field>
                <Field label="Port">
                  <input type="number" min={1} max={65535} className={inputClass} value={appPort} onChange={(e) => setAppPort(Number(e.target.value))} />
                </Field>
              </div>
              <Field label="App path" hint="Where visitors land">
                <input className={inputClass} value={appPath} onChange={(e) => setAppPath(e.target.value)} />
              </Field>
              <Field label="Health check path" hint="Must answer 200 when the app is ready">
                <input className={inputClass} value={healthPath} onChange={(e) => setHealthPath(e.target.value)} />
              </Field>
            </div>
            <div className="mt-6 flex items-center gap-3">
              <Button onClick={create} disabled={!name.trim() || kept.length === 0 || busy !== null || appPort < 1 || appPort > 65535}>
                {busy === 'create' ? 'Creating…' : `Create project with ${kept.length} resource${kept.length === 1 ? '' : 's'}`}
              </Button>
              <span className="text-xs text-muted">Still nothing changes in AWS.</span>
            </div>
          </Card>
        </div>
      )}
    </>
  );
}
