import type { ReactNode } from 'react';
import type { DecisionStatus } from '@/lib/queries';
import { formatMoney } from '@/lib/invoice/money';

export const titleClass = 'text-3xl font-semibold tracking-tight sm:text-4xl';
export const sectionTitleClass = 'text-xl font-semibold tracking-tight';
export const panelClass = 'min-w-0 rounded-md border border-line bg-surface p-4 sm:p-6';
export const linkClass = 'text-accent font-medium underline underline-offset-4';
export const controlClass = 'min-h-11 w-full min-w-0 rounded-md border border-muted bg-surface px-3 py-2 text-ink';
export const buttonClass = 'inline-flex min-h-11 items-center justify-center rounded-md border border-accent bg-surface px-4 py-2 font-semibold text-accent hover:bg-canvas';
export const codeBlockClass = 'min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-line bg-canvas p-3 text-sm';

export const statusLabels: Record<DecisionStatus, string> = {
  posted: 'Posted',
  rejected: 'Rejected',
  refused_by_code: 'Refused by code',
  approved: 'Approved',
  needs_review: 'Needs review',
  received: 'Received',
};

export function StatusBadge({ status }: { status: DecisionStatus }) {
  return (
    <span className="inline-flex rounded border border-line bg-canvas px-2 py-0.5 text-sm font-semibold text-ink">
      {statusLabels[status]}
    </span>
  );
}

export function Hash({ value }: { value: string }) {
  return <code className="tabular-nums" title={value}>{value.slice(0, 12)}…</code>;
}

export function UtcTime({ value }: { value: string }) {
  const iso = new Date(value).toISOString();
  return <time className="tabular-nums" dateTime={iso}>{iso.slice(0, 19).replace('T', ' ')} UTC</time>;
}

export function DateFields({ from, to }: { from?: string; to?: string }) {
  return (
    <>
      <label className="grid content-start gap-1 text-sm font-medium">
        From (UTC)
        <input className={controlClass} type="date" name="from" defaultValue={from} />
      </label>
      <label className="grid content-start gap-1 text-sm font-medium">
        To (UTC)
        <input className={controlClass} type="date" name="to" defaultValue={to} />
      </label>
    </>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm font-medium text-muted">{label}</dt>
      <dd className="mt-1 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function formatTotal(cents: number | null, currency: unknown) {
  if (cents === null) return '—';
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return `${cents.toLocaleString('en-US')} cents`;
  return `${currency} ${formatMoney(cents)}`;
}
