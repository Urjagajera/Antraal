import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { ProjectStatus } from '@antraal/core';
import { STATUS_LABEL, formatCost } from '../lib';

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

const STATUS_STYLE: Record<ProjectStatus, string> = {
  awake: 'bg-ok-soft text-ok',
  sleeping: 'bg-deep-soft text-deep',
  waking: 'bg-amber-soft text-amber',
  'sleeping-in-progress': 'bg-amber-soft text-amber',
  error: 'bg-danger-soft text-danger',
};

export function StatusBadge({ status }: { status: ProjectStatus }) {
  return (
    <span className={cx('inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium', STATUS_STYLE[status])}>
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      {STATUS_LABEL[status]}
    </span>
  );
}

/** A cost that is always marked as an estimate; null shows as "not priced". */
export function Cost({ value, suffix = '/mo', className }: { value: number | null | undefined; suffix?: string; className?: string }) {
  const unknown = value === null || value === undefined;
  return (
    <span className={cx('tabular-nums', unknown && 'text-muted italic', className)} title={unknown ? 'Price not filled in yet' : 'Estimated'}>
      {formatCost(value)}
      {!unknown && <span className="text-muted">{suffix}</span>}
    </span>
  );
}

export function EstimatedNote() {
  return (
    <p className="text-xs text-muted">
      All costs are <span className="font-medium text-amber">estimated</span> list prices (USD, ap-south-1), before free tier or credits.
      “not priced” means the price has not been filled in yet.
    </p>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cx('rounded-xl border border-line bg-card', className)}>{children}</section>;
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' };

export function Button({ variant = 'primary', className, ...props }: ButtonProps) {
  return (
    <button
      {...props}
      className={cx(
        'inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        variant === 'primary' && 'bg-deep text-paper hover:bg-deep/90',
        variant === 'secondary' && 'border border-line bg-card text-ink hover:bg-paper',
        variant === 'danger' && 'bg-danger text-white hover:bg-danger/90',
        className,
      )}
    />
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <div className="mt-1 text-sm text-muted">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center gap-3 py-12 text-sm text-muted" role="status">
      <span className="size-4 animate-spin rounded-full border-2 border-line border-t-deep" aria-hidden />
      {label}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div className="rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger" role="alert">
      <p>{error.message}</p>
      {onRetry && (
        <button className="mt-2 font-medium underline" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Notice({ tone = 'amber', title, children }: { tone?: 'amber' | 'deep' | 'danger'; title?: ReactNode; children: ReactNode }) {
  const style = { amber: 'border-amber/30 bg-amber-soft', deep: 'border-deep/20 bg-deep-soft', danger: 'border-danger/30 bg-danger-soft' }[tone];
  return (
    <div className={cx('rounded-lg border px-4 py-3 text-sm', style)}>
      {title && <p className="mb-1 font-medium">{title}</p>}
      <div className="text-ink/80">{children}</div>
    </div>
  );
}

export function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono text-[0.8rem] text-muted">{children}</span>;
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      {hint && <span className="mt-0.5 block text-xs text-muted">{hint}</span>}
      <div className="mt-1.5">{children}</div>
    </label>
  );
}

export const inputClass =
  'w-full rounded-lg border border-line bg-card px-3 py-2 text-sm placeholder:text-muted/60 focus:border-deep focus:outline-none';
