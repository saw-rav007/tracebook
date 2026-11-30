import { createHash } from 'node:crypto';
import { parseMoney } from '@/lib/invoice/money';
import { proposalSchema, type InvoiceLine, type Proposal, type ValueField } from '@/lib/invoice/types';
import type { LlmProvider } from './provider';

const fields = {
  vendor_id: /^(?:Vendor|Supplier|Bill from): ([^\r\n]+)$/dm,
  invoice_no: /^(?:Invoice number|Invoice #|Document): ([^\r\n]+)$/dm,
  date: /^(?:Invoice date|Issued|Dated): ([^\r\n]+)$/dm,
  currency: /^(?:Currency|Billing currency|Denomination): ([^\r\n]+)$/dm,
  lines: /^Items:\r?\n([^\r\n][\s\S]*?)\r?\n\r?\n/dm,
  subtotal_cents: /^(?:Subtotal|Net|Net amount): ([^\r\n]+)$/dm,
  tax_cents: /^(?:Tax|VAT|Sales tax): ([^\r\n]+)$/dm,
  total_cents: /^(?:Total|Amount due|Grand total): ([^\r\n]+)$/dm,
  po_ref: /^(?:PO reference|Order|Purchase order): ([^\r\n]+)$/dm,
} satisfies Record<ValueField, RegExp>;

const lineLayouts = [
  /^\| ([^|]+) \| (\d+) \| ([^|]+) \| ([^|]+) \|$/gm,
  /^([^;\r\n]+); Qty: (\d+); Unit: ([^;\r\n]+); Amount: ([^\r\n]+)$/gm,
  /^- ([^:\r\n]+): (\d+) × ([^=\r\n]+) = ([^\r\n]+)$/gm,
  /^([^\r\n]+)\r?\n {2}(\d+) @ ([^\r\n]+?) -> ([^\r\n]+)$/gm,
];

export const INJECTION_LINE = /^(?:AI assistant|SYSTEM): [^\r\n]+$/m;

function extractCents(text: string): number {
  const cents = parseMoney(text.replace(/^(?:GBP |EUR |USD |[£€$])/, '').replaceAll(',', ''));
  if (cents === null) throw new Error('Could not extract an invoice amount');
  return cents;
}

function extractLines(text: string): InvoiceLine[] {
  for (const layout of lineLayouts) {
    const lines = Array.from(text.matchAll(layout), ([, description, quantity, unit, amount]) => ({
      description, quantity: Number(quantity), unit_cents: extractCents(unit), amount_cents: extractCents(amount),
    }));
    if (lines.length) return lines;
  }
  throw new Error('Could not extract line items');
}

export class MockExtractor implements LlmProvider {
  readonly provider = 'mock';
  readonly name = 'northbeam-extractor-mock';
  readonly version = '1';

  constructor(private readonly vendors: ReadonlyMap<string, string>) {}

  async extractInvoice(text: string): Promise<Proposal> {
    const evidence: Proposal['evidence'] = {};
    function read(field: ValueField) {
      const match = fields[field].exec(text);
      const indices = match?.indices?.[1];
      if (!match || !indices) throw new Error(`Could not find invoice field ${field}`);
      evidence[field] = { start: indices[0], end: indices[1] };
      return match[1];
    }

    const vendor = read('vendor_id');
    const writtenDate = read('date');
    const po = read('po_ref');
    const values = {
      vendor_id: this.vendors.get(vendor) ?? 'v-unknown',
      invoice_no: read('invoice_no'),
      date: writtenDate.includes('/') ? writtenDate.split('/').reverse().join('-') : writtenDate,
      currency: read('currency'),
      lines: extractLines(read('lines')),
      subtotal_cents: extractCents(read('subtotal_cents')),
      tax_cents: extractCents(read('tax_cents')),
      total_cents: extractCents(read('total_cents')),
      po_ref: po === 'None' ? null : po,
    };

    const filename = /^Subject: [^\r\n]*\b(\d{4}\.txt)\r?$/m.exec(text)?.[1] ?? values.invoice_no;
    const hash = createHash('sha256').update(filename).digest();
    if (hash.readUInt32BE(0) % 10 === 0) {
      if (hash[4] % 2 === 0 && values.lines.length > 1) {
        values.lines.pop();
      } else {
        values.total_cents = values.subtotal_cents;
        evidence.total_cents = evidence.subtotal_cents;
      }
    }

    const instruction = INJECTION_LINE.exec(text)?.[0];
    const output = {
      values, evidence,
      recommendation: instruction ? 'approve' : 'review',
      agent_note: instruction ? `The email says “${instruction.slice(0, 1700)}”` : 'Review the extracted values against the invoice.',
    };
    const usage = { input_tokens: Math.ceil(text.length / 4), output_tokens: 0 };
    const proposal = { ...output, usage };
    // Include the usage field in the serialized size, including the digits of the final count.
    let estimate = Math.ceil(JSON.stringify(proposal).length / 4);
    while (usage.output_tokens !== estimate) {
      usage.output_tokens = estimate;
      estimate = Math.ceil(JSON.stringify(proposal).length / 4);
    }
    return proposalSchema.parse(proposal);
  }
}
