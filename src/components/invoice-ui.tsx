import type { Proposal, ValueField } from '@/lib/invoice/types';
import { reference } from '@/lib/invoice/fixtures';

export const linkClass = 'font-medium text-accent underline underline-offset-4';
export const buttonClass = 'min-h-11 rounded-md border border-accent px-4 py-2 font-semibold text-accent hover:bg-canvas disabled:opacity-60';
export const primaryClass = 'min-h-11 rounded-md bg-accent px-4 py-2 font-semibold text-surface hover:brightness-110 disabled:opacity-60';
export const headingClass = 'text-3xl font-semibold tracking-tight sm:text-4xl';

export function vendorName(id: string) {
  return reference.vendors.find((vendor) => vendor.id === id)?.name ?? `Unknown vendor (${id})`;
}

export const fieldLabels: Record<ValueField, string> = {
  vendor_id: 'Vendor ID', invoice_no: 'Invoice number', date: 'Invoice date', currency: 'Currency',
  lines: 'Line items', subtotal_cents: 'Subtotal', tax_cents: 'Tax', total_cents: 'Total', po_ref: 'Purchase order',
};

export function EvidenceEmail({ text, evidence }: { text: string; evidence: Proposal['evidence'] }) {
  const spans = Object.values(evidence).filter(({ start, end }) => start < end && end <= text.length)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: typeof spans = [];
  for (const span of spans) {
    const previous = merged.at(-1);
    if (previous && span.start < previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push({ ...span });
  }
  let cursor = 0;
  return (
    <pre className="whitespace-pre-wrap break-words rounded-lg border border-line bg-surface p-4 text-sm leading-relaxed">
      {merged.map(({ start, end }) => {
        const prefix = text.slice(cursor, start);
        cursor = end;
        return <span key={start}>{prefix}<mark className="rounded-sm bg-accent/20 text-ink">{text.slice(start, end)}</mark></span>;
      })}
      {text.slice(cursor)}
    </pre>
  );
}
