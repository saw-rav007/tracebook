'use server';

import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { z } from 'zod';
import { getApp } from '@/lib/app';
import type { CheckResult } from '@/lib/invoice/checks';
import { DEMO_AS_OF, reference } from '@/lib/invoice/fixtures';
import { parseMoney } from '@/lib/invoice/money';
import { runDemoMutation } from '@/lib/invoice/pipeline';
import { createApproval, postInvoice, recordRejection } from '@/lib/invoice/posting';
import { inReviewQueue, readIntakeDecisions, readyInvoices, receivedHistory } from '@/lib/invoice/queries';
import { makeInProcessTracer } from '@/lib/invoice/tracer';
import { CURRENCIES, invoiceValuesSchema } from '@/lib/invoice/types';
import { DEMO_TENANT } from '@/lib/tenants';

const idSchema = z.string().regex(/^nb-inv-\d{4}$/);
const reviewerSchema = z.string().trim().regex(/^[a-zA-Z0-9._-]{1,48}$/);
const traceableText = z.string().refine((text) => !/[\u0000\uD800-\uDFFF]/u.test(text), 'Invalid characters');
const money = z.string().transform((text, ctx) => {
  const cents = parseMoney(text);
  if (cents !== null) return cents;
  ctx.addIssue({ code: 'custom', message: 'Enter a decimal amount with up to two decimal places' });
  return z.NEVER;
});
const edit = z.object({
  reviewer: reviewerSchema,
  vendor_id: traceableText.trim(), invoice_no: traceableText.trim(), date: z.string(),
  currency: z.enum(CURRENCIES), po_ref: traceableText.trim().transform((text) => text || null),
  subtotal_cents: money, tax_cents: money, total_cents: money,
  lines: z.array(z.object({
    description: traceableText.trim(), quantity: z.string().regex(/^\d{1,7}$/).transform(Number),
    unit_cents: money, amount_cents: money,
  })).min(1).max(100),
  flags: z.array(z.literal('duplicate_amount_date')).max(1),
});

export interface ReviewState {
  message: string;
  submission?: number;
  results?: CheckResult[];
  values?: Record<string, string>;
  lines?: { description: string; quantity: string; unit_cents: string; amount_cents: string }[];
  acknowledgedFlags?: string[];
}

async function reviewContext(id: string, includeHistory = false) {
  if (!idSchema.safeParse(id).success) notFound();
  const { db } = await getApp();
  const decisions = await readIntakeDecisions(db, includeHistory ? undefined : id);
  const invoice = readyInvoices(decisions).find((entry) => entry.id === id);
  if (!invoice) notFound();
  return { db, decisions, invoice };
}

function refreshInvoice(id: string) {
  revalidatePath('/demo');
  revalidatePath('/review');
  revalidatePath(`/review/${id}`);
}

export async function approveInvoice(id: string, previous: ReviewState, data: FormData): Promise<ReviewState> {
  return runDemoMutation(async () => {
    const { db, decisions, invoice } = await reviewContext(id, true);
    if (!inReviewQueue(invoice)) redirect(`/review/${id}`);
    const descriptions = data.getAll('description');
    const quantities = data.getAll('quantity');
    const units = data.getAll('unit_cents');
    const amounts = data.getAll('amount_cents');
    const lines = descriptions.map((description, i) => ({
      description, quantity: quantities[i], unit_cents: units[i], amount_cents: amounts[i],
    }));
    const fields = {
      reviewer: data.get('reviewer'), vendor_id: data.get('vendor_id'), invoice_no: data.get('invoice_no'),
      date: data.get('date'), currency: data.get('currency'), po_ref: data.get('po_ref'),
      subtotal_cents: data.get('subtotal_cents'), tax_cents: data.get('tax_cents'), total_cents: data.get('total_cents'),
    };
    const asString = (value: FormDataEntryValue | null | undefined, limit: number) =>
      typeof value === 'string' ? value.slice(0, limit) : '';
    const flags = data.getAll('flags');
    const formState = {
      submission: (previous.submission ?? 0) + 1,
      values: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, asString(value, 64)])),
      lines: lines.slice(0, 100).map((line) => ({
        description: asString(line.description, 200), quantity: asString(line.quantity, 7),
        unit_cents: asString(line.unit_cents, 20), amount_cents: asString(line.amount_cents, 20),
      })),
      acknowledgedFlags: flags.filter((flag) => flag === 'duplicate_amount_date'),
    };
    const parsed = edit.safeParse({ ...fields, lines, flags });
    if (!parsed.success || [quantities, units, amounts].some((column) => column.length !== lines.length)) {
      const first = parsed.error?.issues[0];
      return { ...formState, message: first ? `Check ${first.path.join(' / ').replaceAll('_', ' ')}. ${first.message}` : 'Check the line item fields.' };
    }
    const { reviewer, flags: acknowledgedFlags, ...submitted } = parsed.data;
    const values = invoiceValuesSchema.safeParse(submitted);
    if (!values.success) {
      const issue = values.error.issues[0];
      return { ...formState, message: `Check ${issue.path.join(' / ').replaceAll('_', ' ')}. ${issue.message}` };
    }
    const result = await createApproval(db, {
      tenantId: DEMO_TENANT.id, decisionId: id, reviewer, values: values.data,
      proposedValues: invoice.proposal.values, acknowledgedFlags,
      receivedHistory: receivedHistory(decisions, id, invoice.inputSeq),
      reference, asOf: DEMO_AS_OF, tracer: makeInProcessTracer(),
    });
    if (!result.ok) {
      const message = result.reason === 'flags_not_acknowledged'
        ? 'Approval refused. Acknowledge the flagged checks and submit again.'
        : 'Approval refused by code. Review the failed checks and correct the fields.';
      return { ...formState, message, results: result.report.results };
    }
    refreshInvoice(id);
    redirect(`/review/${id}`);
  });
}

export async function rejectInvoice(id: string, data: FormData) {
  await runDemoMutation(async () => {
    const { invoice } = await reviewContext(id);
    if (!inReviewQueue(invoice)) return;
    const parsed = z.object({ reviewer: reviewerSchema, reason: traceableText.trim().min(1).max(500) }).safeParse({
      reviewer: data.get('reviewer'), reason: data.get('reason'),
    });
    if (!parsed.success) redirect(`/review/${id}?error=rejection`);
    await recordRejection(makeInProcessTracer(), { decisionId: id, ...parsed.data });
    refreshInvoice(id);
  });
  redirect(`/review/${id}`);
}

export async function postApprovedInvoice(id: string) {
  await runDemoMutation(async () => {
    const { db, invoice } = await reviewContext(id);
    if (invoice.approvalId && invoice.review === 'approved' && !invoice.posted) {
      await postInvoice(db, invoice.approvalId, {
        tenantId: DEMO_TENANT.id, reference, asOf: DEMO_AS_OF, tracer: makeInProcessTracer(),
      });
      refreshInvoice(id);
    }
  });
  redirect(`/review/${id}`);
}
