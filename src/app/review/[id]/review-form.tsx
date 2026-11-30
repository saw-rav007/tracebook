'use client';

import { useActionState, useState } from 'react';
import { FieldChecks } from '@/components/invoice-field-checks';
import type { CheckResult } from '@/lib/invoice/checks';
import { formatMoney } from '@/lib/invoice/money';
import type { Currency, InvoiceValues, ValueField } from '@/lib/invoice/types';
import { approveInvoice, type ReviewState } from './actions';

const inputClass = 'min-h-11 w-full rounded-md border border-line bg-canvas px-3 py-2 text-ink';
const initialState: ReviewState = { message: '' };
const blankLine = { description: '', quantity: '', unit_cents: '', amount_cents: '' };

export default function ReviewForm({ id, proposal, checks, currencies }: {
  id: string; proposal: InvoiceValues; checks: CheckResult[]; currencies: readonly Currency[];
}) {
  const [state, dispatch, pending] = useActionState(approveInvoice.bind(null, id), initialState, `/review/${id}`);
  return <Fields key={state.submission ?? 0} {...{ state, dispatch, pending, proposal, checks, currencies }} />;
}

function Fields({ state, dispatch, pending, proposal, checks, currencies }: {
  state: ReviewState; dispatch: (form: FormData) => void; pending: boolean; proposal: InvoiceValues; checks: CheckResult[];
  currencies: readonly Currency[];
}) {
  const originalLines = proposal.lines.map((line) => ({
    description: line.description, quantity: String(line.quantity),
    unit_cents: formatMoney(line.unit_cents), amount_cents: formatMoney(line.amount_cents),
  }));
  const [rows, setRows] = useState(() => (state.lines?.length ? state.lines : originalLines).map((line, key) => ({ key, line })));
  const results = state.results ?? checks;

  function field(name: Exclude<ValueField, 'lines' | 'currency'>, label: string, value: string) {
    const decimal = name.endsWith('_cents');
    return (
      <div className="space-y-1">
        <label className="block text-sm font-medium">
          {label}
          <input className={inputClass} name={name} defaultValue={state.values?.[name] ?? value} required={name !== 'po_ref'}
            type={name === 'date' ? 'date' : 'text'} inputMode={decimal ? 'decimal' : undefined}
            maxLength={decimal ? 20 : 64} />
        </label>
        <FieldChecks results={results} field={name} />
      </div>
    );
  }

  return (
    <form action={dispatch} className="space-y-5 rounded-lg border border-line bg-surface p-4">
      {state.message && <p role="alert" className="rounded-md border border-line bg-canvas p-3 font-medium">{state.message}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        {field('vendor_id', 'Vendor ID', proposal.vendor_id)}
        {field('invoice_no', 'Invoice number', proposal.invoice_no)}
        {field('date', 'Invoice date', proposal.date)}
        <div className="space-y-1">
          <label className="block text-sm font-medium">
            Currency
            <select className={inputClass} name="currency" defaultValue={state.values?.currency ?? proposal.currency}>
              {currencies.map((currency) => <option key={currency}>{currency}</option>)}
            </select>
          </label>
          <FieldChecks results={results} field="currency" />
        </div>
        {field('po_ref', 'Purchase order', proposal.po_ref ?? '')}
        {field('subtotal_cents', 'Subtotal', formatMoney(proposal.subtotal_cents))}
        {field('tax_cents', 'Tax', formatMoney(proposal.tax_cents))}
        {field('total_cents', 'Total', formatMoney(proposal.total_cents))}
      </div>
      <fieldset className="min-w-0 space-y-3">
        <legend className="font-semibold">Line items</legend>
        <FieldChecks results={results} field="lines" />
        {rows.map(({ key, line }, index) => (
          <fieldset key={key} className="min-w-0 rounded-md border border-line p-3">
            <legend className="px-1 text-sm font-medium">Line {index + 1}</legend>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <label className="col-span-2">Description<input className={inputClass} name="description" defaultValue={line.description} maxLength={200} required /></label>
              <label>Quantity<input className={inputClass} name="quantity" defaultValue={line.quantity} inputMode="numeric" maxLength={7} required /></label>
              <label>Unit price<input className={inputClass} name="unit_cents" defaultValue={line.unit_cents} inputMode="decimal" maxLength={20} required /></label>
              <label>Line amount<input className={inputClass} name="amount_cents" defaultValue={line.amount_cents} inputMode="decimal" maxLength={20} required /></label>
            </div>
            <button type="button" aria-label={`Remove line ${index + 1}`} disabled={rows.length <= 1}
              className="mt-2 min-h-11 text-sm font-medium text-accent underline disabled:opacity-60"
              onClick={() => setRows((current) => current.filter((row) => row.key !== key))}>Remove line</button>
          </fieldset>
        ))}
        <button type="button" disabled={rows.length >= 100} className="min-h-11 rounded-md border border-accent px-3 text-sm font-semibold text-accent disabled:opacity-60"
          onClick={() => setRows((current) => [...current, { key: (current.at(-1)?.key ?? -1) + 1, line: blankLine }])}>Add line</button>
      </fieldset>
      {results.filter((check) => !check.ok && check.severity === 'flag').map(({ code, reason }) => (
        <label key={code} className="flex items-start gap-2 text-sm">
          <input className="mt-1" type="checkbox" name="flags" value={code} defaultChecked={state.acknowledgedFlags?.includes(code)} />
          Acknowledge flag: {reason}
        </label>
      ))}
      <label className="block max-w-xs text-sm font-medium">
        Reviewer pseudonym
        <input className={inputClass} name="reviewer" defaultValue={state.values?.reviewer ?? 'reviewer-1'}
          required maxLength={48} />
      </label>
      <button type="submit" disabled={pending} className="min-h-11 rounded-md bg-accent px-4 py-2 font-semibold text-surface disabled:opacity-60">
        {pending ? 'Checking approval…' : 'Approve'}
      </button>
    </form>
  );
}
