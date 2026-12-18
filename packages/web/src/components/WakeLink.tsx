import { useState } from 'react';
import { api, apiUrl } from '../api';
import { wakeLinkUrl } from '../lib';
import { Mono } from './ui';

/** The full wake link with a copy button. Demo mode has no API, so there is no link to open. */
export function WakeLink({ projectId }: { projectId: string }) {
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  if (api.mode === 'mock' || !apiUrl) {
    return (
      <span title="Demo mode: the real link starts with your API address">
        <Mono>/w/{projectId}</Mono> <span className="text-xs text-muted">(demo)</span>
      </span>
    );
  }
  const url = wakeLinkUrl(apiUrl, projectId);
  const copy = () =>
    navigator.clipboard.writeText(url).then(
      () => setCopied('yes'),
      () => setCopied('failed'),
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <a href={url} target="_blank" rel="noreferrer" className="break-all hover:underline">
        <Mono>{url}</Mono>
      </a>
      <button type="button" onClick={copy} className="rounded border border-line px-2 py-0.5 text-xs font-medium text-muted hover:text-ink" aria-live="polite">
        {copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Select and copy' : 'Copy'}
      </button>
    </span>
  );
}
