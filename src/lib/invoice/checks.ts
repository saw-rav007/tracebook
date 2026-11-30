// Deterministic invoice checks (lead-owned). Pure functions over integer cents.
// The model's opinion never enters here: only the asserted values and reference/history data do.
//
// Severity:
//   block : the values can never be posted (an approval cannot override it).
//   flag  : routes to review; posting is allowed only on a human approval that acknowledges it.
// Every invoice goes to review anyway in the demo (policy auto_approve = false).
import { invoiceKey, invoiceValuesSchema, type InvoiceValues, type PriorInvoice, type Reference } from './types';

export type CheckSeverity = 'block' | 'flag';
export type CheckCode =
  | 'schema'
  | 'amounts_positive'
  | 'line_amounts'
  | 'lines_sum'
  | 'total'
  | 'vendor_allowlisted'
  | 'currency'
  | 'tax_rate'
  | 'vendor_limit'
  | 'po_required'
  | 'po_exists'
  | 'po_vendor'
  | 'po_remaining'
  | 'date_not_future'
  | 'duplicate_invoice_no'
  | 'duplicate_amount_date';

export interface CheckResult {
  code: CheckCode;
  ok: boolean;
  severity: CheckSeverity;
  reason: string;
}

export interface CheckContext {
  reference: Reference;
  /** Invoices already posted or received before this one (must not include this invoice itself). */
  history: PriorInvoice[];
  /** Cents already posted against each PO id. */
  poPostedCents: ReadonlyMap<string, number>;
  /** Business date the checks run "as of" (YYYY-MM-DD). */
  asOf: string;
  /** Whether a PO reference is mandatory (Northbeam policy: yes). */
  requirePo?: boolean;
}

export interface CheckReport {
  results: CheckResult[];
  /** No failing block-severity check. */
  postable: boolean;
  /** No failing check at all. */
  clean: boolean;
  blocking: CheckCode[];
  flags: CheckCode[];
}

const DAY_MS = 86_400_000;

/** Tax for a rate in basis points, rounded half-up, in integer arithmetic. */
export function taxFor(subtotalCents: number, rateBps: number): number {
  return Math.floor((subtotalCents * rateBps + 5_000) / 10_000);
}

function fmt(c: number): string {
  const a = Math.abs(c);
  return `${c < 0 ? '-' : ''}${Math.trunc(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
}

export function summarize(results: CheckResult[]): CheckReport {
  const blocking = results.filter((r) => !r.ok && r.severity === 'block').map((r) => r.code);
  const flags = results.filter((r) => !r.ok && r.severity === 'flag').map((r) => r.code);
  return { results, postable: blocking.length === 0, clean: blocking.length + flags.length === 0, blocking, flags };
}

/** Run every check. Unknown/malformed input yields a single failing `schema` check, never a throw. */
export function runChecks(input: unknown, ctx: CheckContext): CheckReport {
  const parsed = invoiceValuesSchema.safeParse(input);
  if (!parsed.success) {
    return summarize([{ code: 'schema', ok: false, severity: 'block', reason: 'values do not match the invoice schema' }]);
  }
  const v: InvoiceValues = parsed.data;
  const out: CheckResult[] = [{ code: 'schema', ok: true, severity: 'block', reason: 'values match the schema' }];
  const push = (code: CheckCode, ok: boolean, reason: string, severity: CheckSeverity = 'block') =>
    out.push({ code, ok, severity, reason });

  const allPositive =
    v.lines.every((l) => l.amount_cents > 0 && l.unit_cents > 0) && v.subtotal_cents > 0 && v.tax_cents >= 0 && v.total_cents > 0;
  push('amounts_positive', allPositive, allPositive ? 'all amounts positive' : 'zero or negative amount (credit notes are out of scope)');

  const badLines = v.lines.map((l, i) => ({ l, i })).filter(({ l }) => l.quantity * l.unit_cents !== l.amount_cents);
  push(
    'line_amounts',
    badLines.length === 0 && v.lines.every((l) => Number.isSafeInteger(l.quantity * l.unit_cents)),
    badLines.length === 0 ? 'every line: quantity × unit = amount' : `line ${badLines[0].i + 1}: quantity × unit ≠ amount`,
  );

  let linesSum = 0;
  for (const l of v.lines) linesSum += l.amount_cents;
  push('lines_sum', linesSum === v.subtotal_cents, linesSum === v.subtotal_cents
    ? 'lines sum to subtotal'
    : `lines sum to ${fmt(linesSum)}, subtotal says ${fmt(v.subtotal_cents)}`);

  const expectedTotal = v.subtotal_cents + v.tax_cents;
  push('total', expectedTotal === v.total_cents, expectedTotal === v.total_cents
    ? 'subtotal + tax = total'
    : `subtotal + tax = ${fmt(expectedTotal)}, total says ${fmt(v.total_cents)}`);

  const vendor = ctx.reference.vendors.find((x) => x.id === v.vendor_id);
  const allowed = !!vendor?.allowlisted;
  push('vendor_allowlisted', allowed, allowed ? `vendor ${v.vendor_id} is on the allowlist` : `vendor ${v.vendor_id} is not on the allowlist`);

  if (vendor) {
    push('currency', vendor.currency === v.currency, vendor.currency === v.currency
      ? `currency ${v.currency} matches vendor`
      : `vendor invoices in ${vendor.currency}, invoice says ${v.currency}`);
    const rateOk = vendor.tax_rates_bps.some((bps) => taxFor(v.subtotal_cents, bps) === v.tax_cents);
    push('tax_rate', rateOk, rateOk
      ? 'tax matches an allowed rate for this vendor'
      : `tax ${fmt(v.tax_cents)} matches none of the vendor's rates (${vendor.tax_rates_bps.map((b) => b / 100 + '%').join(', ')})`);
    const underLimit = v.total_cents <= vendor.limit_cents;
    push('vendor_limit', underLimit, underLimit
      ? 'within the per-invoice limit'
      : `total ${fmt(v.total_cents)} exceeds the vendor limit ${fmt(vendor.limit_cents)}`);
  } else {
    push('currency', false, 'unknown vendor: currency cannot be checked');
    push('tax_rate', false, 'unknown vendor: tax rate cannot be checked');
    push('vendor_limit', false, 'unknown vendor: no limit on file');
  }

  const requirePo = ctx.requirePo ?? true;
  push('po_required', !requirePo || v.po_ref !== null, v.po_ref !== null ? 'PO reference present' : requirePo ? 'no PO reference (policy requires one)' : 'PO not required');
  if (v.po_ref !== null) {
    const po = ctx.reference.purchase_orders.find((p) => p.id === v.po_ref);
    push('po_exists', !!po, po ? `PO ${v.po_ref} exists` : `PO ${v.po_ref} does not exist`);
    if (po) {
      const sameVendor = po.vendor_id === v.vendor_id && po.currency === v.currency;
      push('po_vendor', sameVendor, sameVendor ? 'PO belongs to this vendor and currency' : `PO ${po.id} belongs to another vendor or currency`);
      const remaining = po.amount_cents - (ctx.poPostedCents.get(po.id) ?? 0);
      push('po_remaining', v.total_cents <= remaining, v.total_cents <= remaining
        ? `within PO remaining ${fmt(remaining)}`
        : `total ${fmt(v.total_cents)} exceeds PO remaining ${fmt(remaining)}`);
    }
  }

  const notFuture = v.date <= ctx.asOf;
  push('date_not_future', notFuture, notFuture ? 'invoice date is not in the future' : `invoice date ${v.date} is after ${ctx.asOf}`);

  const key = invoiceKey(v);
  const dupNo = ctx.history.some((h) => h.key === key);
  push('duplicate_invoice_no', !dupNo, dupNo ? `invoice ${v.invoice_no} from ${v.vendor_id} was already received` : 'no earlier invoice with this number');

  const near = ctx.history.find(
    (h) => h.key !== key && h.vendor_id === v.vendor_id && h.total_cents === v.total_cents && daysBetween(h.date, v.date) <= 30,
  );
  push('duplicate_amount_date', !near, near
    ? `same vendor and amount as ${near.invoice_no} within 30 days (possible duplicate)`
    : 'no same-amount invoice from this vendor within 30 days', 'flag');

  return summarize(out);
}
