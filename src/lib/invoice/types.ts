// Shared contract for the Northbeam Supplies AP invoice-intake demo (lead-owned).
// Money is integer minor units (cents) everywhere; no floats touch a money value.
import { z } from 'zod';

export const CURRENCIES = ['GBP', 'EUR', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];

const cents = z.number().int().safe();
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), 'invalid date');

export const invoiceLineSchema = z.object({
  description: z.string().min(1).max(200),
  quantity: z.number().int().min(1).max(1_000_000),
  unit_cents: cents.min(0),
  amount_cents: cents,
});

/** The structured values a proposal (agent) or an approval (human) asserts about an invoice. */
export const invoiceValuesSchema = z.object({
  vendor_id: z.string().min(1).max(64),
  invoice_no: z.string().min(1).max(64),
  date: isoDate,
  currency: z.enum(CURRENCIES),
  lines: z.array(invoiceLineSchema).min(1).max(100),
  subtotal_cents: cents,
  tax_cents: cents,
  total_cents: cents,
  po_ref: z.string().min(1).max(64).nullable(),
});
export type InvoiceLine = z.infer<typeof invoiceLineSchema>;
export type InvoiceValues = z.infer<typeof invoiceValuesSchema>;

export const VALUE_FIELDS = ['vendor_id', 'invoice_no', 'date', 'currency', 'lines', 'subtotal_cents', 'tax_cents', 'total_cents', 'po_ref'] as const;
export type ValueField = (typeof VALUE_FIELDS)[number];

/** Character offsets into the source email text that support a proposed field. */
export const evidenceSpanSchema = z.object({ start: z.number().int().min(0), end: z.number().int().min(0) });
export type EvidenceSpan = z.infer<typeof evidenceSpanSchema>;

/** What the (mock) model returns. Its opinion (`agent_note`, `recommendation`) is recorded but never trusted. */
export const proposalSchema = z.object({
  values: invoiceValuesSchema,
  evidence: z.partialRecord(z.enum(VALUE_FIELDS), evidenceSpanSchema),
  recommendation: z.enum(['approve', 'review', 'reject']),
  agent_note: z.string().max(2000),
  usage: z.object({ input_tokens: z.number().int().min(0), output_tokens: z.number().int().min(0) }),
});
export type Proposal = z.infer<typeof proposalSchema>;

/** Reference data (fixtures/invoices/reference.json). */
export interface Vendor {
  id: string;
  name: string;
  currency: Currency;
  /** Allowed tax rates in basis points (2000 = 20%). */
  tax_rates_bps: number[];
  /** Per-invoice limit in cents. */
  limit_cents: number;
  allowlisted: boolean;
}
export interface PurchaseOrder {
  id: string;
  vendor_id: string;
  currency: Currency;
  amount_cents: number;
}
export interface Reference {
  vendors: Vendor[];
  purchase_orders: PurchaseOrder[];
}

/** A previously seen invoice (posted, or received earlier) used for duplicate detection. */
export interface PriorInvoice {
  key: string; // `${vendor_id}:${invoice_no}`
  vendor_id: string;
  invoice_no: string;
  date: string;
  total_cents: number;
}

export function invoiceKey(v: Pick<InvoiceValues, 'vendor_id' | 'invoice_no'>): string {
  return `${v.vendor_id}:${v.invoice_no}`;
}
