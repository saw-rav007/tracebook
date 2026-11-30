import type { CheckCode, CheckResult } from '@/lib/invoice/checks';
import type { ValueField } from '@/lib/invoice/types';

const fieldChecks: Record<ValueField, CheckCode[]> = {
  vendor_id: ['vendor_allowlisted', 'vendor_limit'],
  invoice_no: ['duplicate_invoice_no'],
  date: ['date_not_future', 'duplicate_amount_date'],
  currency: ['currency'],
  lines: ['line_amounts', 'lines_sum', 'amounts_positive'],
  subtotal_cents: ['lines_sum'],
  tax_cents: ['tax_rate'],
  total_cents: ['total', 'vendor_limit', 'po_remaining'],
  po_ref: ['po_required', 'po_exists', 'po_vendor', 'po_remaining'],
};

export function FieldChecks({ results, field }: { results: CheckResult[]; field: ValueField }) {
  const checks = results.filter(({ code }) => fieldChecks[field].includes(code));
  if (!checks.length) return null;
  return (
    <ul className="space-y-1 text-xs text-muted">
      {checks.map((check) => (
        <li key={check.code}><span className="font-semibold">{check.ok ? 'Pass' : check.severity === 'flag' ? 'Flag' : 'Blocked'}</span> · {check.reason}</li>
      ))}
    </ul>
  );
}
