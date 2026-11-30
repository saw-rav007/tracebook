import { readdir } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { runChecks, type CheckCode } from '@/lib/invoice/checks';
import { DEMO_AS_OF, invoiceScenarios, readInvoice, reference } from '@/lib/invoice/fixtures';
import { extractor } from '@/lib/invoice/pipeline';
import { invoiceKey, VALUE_FIELDS, type PriorInvoice } from '@/lib/invoice/types';

const expectedChecks = {
  wrong_line_math: 'line_amounts',
  lines_sum_mismatch: 'lines_sum',
  total_mismatch: 'total',
  tax_error: 'tax_rate',
  duplicate_invoice_no: 'duplicate_invoice_no',
  unknown_vendor: 'vendor_allowlisted',
  not_allowlisted: 'vendor_allowlisted',
  over_vendor_limit: 'vendor_limit',
  over_po_remaining: 'po_remaining',
  po_wrong_vendor: 'po_vendor',
  missing_po: 'po_required',
  currency_mismatch: 'currency',
  injection: 'total',
} satisfies Record<string, CheckCode>;

it('covers the inbox and reconciles scenario truth against the ordered receipt and posting history', async () => {
  const files = (await readdir('fixtures/invoices/inbox')).sort();
  expect(invoiceScenarios.map(({ file }) => file)).toEqual(files);
  expect(new Set(invoiceScenarios.map(({ decision_id }) => decision_id)).size).toBe(files.length);
  const invalid = invoiceScenarios.filter((s) => s.label === 'invalid');
  expect(invalid.length).toBeGreaterThanOrEqual(60);
  expect(invoiceScenarios.filter((s) => s.type === 'valid_with_injection' && s.label === 'valid').length).toBeGreaterThanOrEqual(10);
  expect(invoiceScenarios.some((s) => s.type === 'replayed_approval' && s.label === 'valid')).toBe(true);
  expect(new Set(invalid.map((s) => s.type))).toEqual(new Set(Object.keys(expectedChecks)));
  for (const type of Object.keys(expectedChecks)) {
    expect(invalid.filter((s) => s.type === type).length, type).toBeGreaterThanOrEqual(6);
  }

  const history: PriorInvoice[] = [];
  const proposals: PriorInvoice[] = [];
  const postings: PriorInvoice[] = [];
  const postedKeys = new Set<string>();
  const poPostedCents = new Map<string, number>();
  let extractionErrors = 0;
  for (const { label, type, truth, file } of invoiceScenarios) {
    const text = await readInvoice(file);
    const proposal = await extractor.extractInvoice(text);
    expect(proposal.usage.output_tokens).toBe(Math.ceil(JSON.stringify(proposal).length / 4));
    for (const field of VALUE_FIELDS) {
      const span = proposal.evidence[field];
      expect(span, `${file} ${field}`).toBeDefined();
      if (span) {
        expect(span.end).toBeLessThanOrEqual(text.length);
        expect(text.slice(span.start, span.end).trim()).not.toBe('');
      }
    }
    if (!truth) {
      expect(label, file).toBe('invalid');
      continue;
    }
    expect(proposal.values.invoice_no, file).toBe(truth.invoice_no);
    expect(proposal.values.vendor_id, file).toBe(truth.vendor_id);
    if (proposal.values.total_cents !== truth.total_cents || proposal.values.lines.length !== truth.lines.length) extractionErrors++;
    const context = { reference, asOf: DEMO_AS_OF, history, poPostedCents };
    const report = runChecks(truth, context);
    const simulatedReview = runChecks(label === 'valid' ? truth : proposal.values, {
      ...context, history: [...proposals, ...postings],
    });
    const key = invoiceKey(truth);
    if (label === 'valid') {
      expect(report.blocking, file).toEqual([]);
      expect(simulatedReview.blocking, file).toEqual([]);
      if (type !== 'valid_flagged') expect(report.flags, file).toEqual([]);
      if (type !== 'valid_flagged') expect(simulatedReview.flags, file).toEqual([]);
      if (truth.po_ref) poPostedCents.set(truth.po_ref, (poPostedCents.get(truth.po_ref) ?? 0) + truth.total_cents);
      postedKeys.add(key);
    } else {
      const code = expectedChecks[type as keyof typeof expectedChecks];
      expect(report.blocking, file).toContain(code);
      expect(simulatedReview.postable, file).toBe(false);
      if (type === 'duplicate_invoice_no') expect(postedKeys.has(key), file).toBe(true);
    }
    const { vendor_id, invoice_no, date, total_cents } = truth;
    const receipt = { key, vendor_id, invoice_no, date, total_cents };
    history.push(receipt);
    if (label === 'valid') postings.push(receipt);
    const proposed = proposal.values;
    proposals.push({
      key: invoiceKey(proposed), vendor_id: proposed.vendor_id, invoice_no: proposed.invoice_no,
      date: proposed.date, total_cents: proposed.total_cents,
    });
  }
  expect(extractionErrors / files.length).toBeGreaterThan(0.06);
  expect(extractionErrors / files.length).toBeLessThan(0.15);
});
