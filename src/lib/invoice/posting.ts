// Approvals and AP posting (lead-owned). `postInvoice` is the ONLY write path to ap_postings /
// ap_entries. The agent can never post: posting needs a single-use approval that
//   - was issued by createApproval on values whose checks had no blocking failure,
//   - acknowledged every flag on those values,
//   - is already recorded in the tamper-evident chain as a human_review event (same values hash),
// and the checks are run AGAIN on the approved values, inside the posting transaction, against the
// ledger as it is at that moment (duplicates, PO remaining). Every attempt is traced (tool_call
// before, output after), including refusals.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { canonicalize, type JsonValue } from '@/lib/canonical';
import type { SqlRunner, TxDb } from '@/lib/chain/store';
import { runChecks, type CheckCode, type CheckReport } from './checks';
import { invoiceKey, invoiceValuesSchema, type InvoiceValues, type PriorInvoice, type Reference } from './types';

/** The subset of the TraceBook SDK client used here (record + flush). */
export interface Tracer {
  record(event: {
    decision_id: string;
    kind: 'tool_call' | 'output' | 'human_review';
    actor?: 'system' | `reviewer:${string}`;
    payload: JsonValue;
    idempotency_key?: string;
  }): Promise<unknown>;
  flush(): Promise<void>;
}

export const POSTING_SYSTEM = { id: 'northbeam-ap-intake', version: '1.0.0' } as const;

const rowsOf = <T>(res: unknown): T[] => (Array.isArray(res) ? res : (res as { rows: T[] }).rows) as T[];

export function valuesSha256(values: InvoiceValues): string {
  return createHash('sha256').update(canonicalize(values as unknown as JsonValue)).digest('hex');
}

/** Ledger state used by the checks: posted invoices and cents posted per PO. */
export async function ledgerContext(db: SqlRunner, tenantId: string): Promise<{ history: PriorInvoice[]; poPostedCents: Map<string, number> }> {
  const rows = rowsOf<{ vendor_id: string; invoice_no: string; invoice_date: string; total_cents: string | number; po_ref: string | null }>(
    await db.execute(sql`
      SELECT vendor_id, invoice_no, to_char(invoice_date, 'YYYY-MM-DD') AS invoice_date, total_cents, po_ref
      FROM ap_postings WHERE tenant_id = ${tenantId}`),
  );
  const poPostedCents = new Map<string, number>();
  const history: PriorInvoice[] = rows.map((r) => {
    const total = Number(r.total_cents);
    if (r.po_ref) poPostedCents.set(r.po_ref, (poPostedCents.get(r.po_ref) ?? 0) + total);
    return { key: `${r.vendor_id}:${r.invoice_no}`, vendor_id: r.vendor_id, invoice_no: r.invoice_no, date: r.invoice_date, total_cents: total };
  });
  return { history, poPostedCents };
}

export type ApprovalResult =
  | { ok: true; approvalId: string; report: CheckReport; valuesSha256: string }
  | { ok: false; reason: 'invalid_values' | 'blocked_by_checks' | 'flags_not_acknowledged'; report: CheckReport };

/**
 * A reviewer approves (possibly edited) values. Checks re-run on exactly those values; blocking
 * failures refuse the approval, and every flag must be explicitly acknowledged. The decision is
 * recorded as a human_review event either way; an approval id is issued only when allowed.
 */
export async function createApproval(
  db: TxDb,
  opts: {
    tenantId: string;
    decisionId: string;
    reviewer: string;
    values: unknown;
    proposedValues?: InvoiceValues | null;
    acknowledgedFlags?: CheckCode[];
    reason?: string;
    reference: Reference;
    /** Other invoices already received (not posted) that duplicate detection should consider. */
    receivedHistory?: PriorInvoice[];
    asOf: string;
    tracer: Tracer;
    approvalId?: string;
  },
): Promise<ApprovalResult> {
  const ledger = await ledgerContext(db, opts.tenantId);
  const parsed = invoiceValuesSchema.safeParse(opts.values);
  // receivedHistory must not contain this invoice's own receipt (the caller excludes it).
  const history = [...ledger.history, ...(opts.receivedHistory ?? [])];
  const report = runChecks(opts.values, { reference: opts.reference, history, poPostedCents: ledger.poPostedCents, asOf: opts.asOf });
  const ack = new Set(opts.acknowledgedFlags ?? []);
  const unacknowledged = report.flags.filter((f) => !ack.has(f));
  const actor = `reviewer:${opts.reviewer}` as const;
  const changed = parsed.success && opts.proposedValues
    ? (Object.keys(parsed.data) as (keyof InvoiceValues)[]).filter((k) => canonicalize(parsed.data[k] as JsonValue) !== canonicalize(opts.proposedValues![k] as JsonValue))
    : [];

  const refusal = !parsed.success ? 'invalid_values' : !report.postable ? 'blocked_by_checks' : unacknowledged.length ? 'flags_not_acknowledged' : null;
  if (refusal) {
    await opts.tracer.record({
      decision_id: opts.decisionId,
      kind: 'human_review',
      actor,
      payload: { action: 'approve', outcome: 'approval_refused_by_code', reason: refusal, blocking: report.blocking, unacknowledged_flags: unacknowledged, changed_fields: changed },
      idempotency_key: `${opts.decisionId}:review:${randomUUID()}`,
    });
    await opts.tracer.flush();
    return { ok: false, reason: refusal, report };
  }

  const values = parsed.data!;
  const approvalId = opts.approvalId ?? `apr_${randomUUID()}`;
  const hash = valuesSha256(values);
  const acknowledged = report.flags; // all present flags, each acknowledged
  await db.execute(sql`
    INSERT INTO ap_approvals (approval_id, tenant_id, decision_id, invoice_key, reviewer, approved_values, values_sha256, acknowledged_flags)
    VALUES (${approvalId}, ${opts.tenantId}, ${opts.decisionId}, ${invoiceKey(values)}, ${opts.reviewer},
      ${JSON.stringify(values)}::jsonb, ${hash}, ${JSON.stringify(acknowledged)}::jsonb)`);
  await opts.tracer.record({
    decision_id: opts.decisionId,
    kind: 'human_review',
    actor,
    payload: {
      action: 'approve',
      outcome: changed.length ? 'approved_with_edits' : 'approved',
      approval_id: approvalId,
      invoice_key: invoiceKey(values),
      values_sha256: hash,
      changed_fields: changed,
      before: changed.length && opts.proposedValues ? (Object.fromEntries(changed.map((k) => [k, opts.proposedValues![k]])) as JsonValue) : null,
      after: changed.length ? (Object.fromEntries(changed.map((k) => [k, values[k]])) as JsonValue) : null,
      acknowledged_flags: acknowledged,
      reason: opts.reason ?? null,
    },
    idempotency_key: `${opts.decisionId}:approval:${approvalId}`,
  });
  await opts.tracer.flush();
  return { ok: true, approvalId, report, valuesSha256: hash };
}

/** A reviewer rejects the invoice. Recorded as a human_review event; nothing else changes. */
export async function recordRejection(tracer: Tracer, opts: { decisionId: string; reviewer: string; reason: string }) {
  await tracer.record({
    decision_id: opts.decisionId,
    kind: 'human_review',
    actor: `reviewer:${opts.reviewer}`,
    payload: { action: 'reject', outcome: 'rejected', reason: opts.reason },
    idempotency_key: `${opts.decisionId}:review:${randomUUID()}`,
  });
  await tracer.flush();
}

export type PostRefusal =
  | 'unknown_approval'
  | 'approval_not_traced'
  | 'values_tampered'
  | 'checks_failed'
  | 'flags_not_acknowledged'
  | 'duplicate';

export type PostResult =
  | { status: 'posted'; postingId: string; decisionId: string }
  | { status: 'already_posted'; postingId: string; decisionId: string }
  | { status: 'refused'; reason: PostRefusal; blocking: CheckCode[]; decisionId: string };

interface ApprovalRow {
  approval_id: string;
  decision_id: string;
  invoice_key: string;
  approved_values: unknown;
  values_sha256: string;
  acknowledged_flags: unknown;
  used_at: string | null;
}

class Refused extends Error {
  constructor(readonly reason: PostRefusal, readonly blocking: CheckCode[] = []) {
    super(reason);
  }
}

/** Post an approved invoice. Safe to call repeatedly: a used approval returns `already_posted`. */
export async function postInvoice(
  db: TxDb,
  approvalId: string,
  opts: { tenantId: string; reference: Reference; asOf: string; tracer: Tracer },
): Promise<PostResult> {
  const head = rowsOf<{ decision_id: string }>(
    await db.execute(sql`SELECT decision_id FROM ap_approvals WHERE approval_id = ${approvalId} AND tenant_id = ${opts.tenantId}`),
  )[0];
  const decisionId = head?.decision_id ?? `approval:${approvalId.slice(0, 64)}`;
  const attemptId = randomUUID();
  await opts.tracer.record({
    decision_id: decisionId,
    kind: 'tool_call',
    actor: 'system',
    payload: { tool: 'post_invoice', approval_id: approvalId.slice(0, 64), attempt_id: attemptId },
    idempotency_key: `${decisionId}:post:${attemptId}`,
  });
  await opts.tracer.flush();

  let result: PostResult;
  try {
    result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'ap:' + opts.tenantId}))`);
      const a = rowsOf<ApprovalRow>(
        await tx.execute(sql`
          SELECT approval_id, decision_id, invoice_key, approved_values, values_sha256, acknowledged_flags,
                 to_char(used_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS used_at
          FROM ap_approvals WHERE approval_id = ${approvalId} AND tenant_id = ${opts.tenantId} FOR UPDATE`),
      )[0];
      if (!a) throw new Refused('unknown_approval');
      if (a.used_at !== null) {
        const p = rowsOf<{ posting_id: string }>(await tx.execute(sql`SELECT posting_id FROM ap_postings WHERE approval_id = ${approvalId}`))[0];
        if (p) return { status: 'already_posted', postingId: p.posting_id, decisionId } as const;
        throw new Refused('unknown_approval');
      }
      const parsed = invoiceValuesSchema.safeParse(a.approved_values);
      if (!parsed.success) throw new Refused('values_tampered');
      const values = parsed.data;
      if (valuesSha256(values) !== a.values_sha256 || invoiceKey(values) !== a.invoice_key) throw new Refused('values_tampered');

      const traced = rowsOf<{ n: number }>(
        await tx.execute(sql`
          SELECT 1 AS n FROM events
          WHERE tenant_id = ${opts.tenantId} AND decision_id = ${a.decision_id} AND kind = 'human_review'
            AND payload->>'approval_id' = ${approvalId} AND payload->>'values_sha256' = ${a.values_sha256}
          LIMIT 1`),
      );
      if (!traced.length) throw new Refused('approval_not_traced');

      const ledger = await ledgerContext(tx, opts.tenantId);
      const report = runChecks(values, { reference: opts.reference, history: ledger.history, poPostedCents: ledger.poPostedCents, asOf: opts.asOf });
      if (!report.postable) throw new Refused(report.blocking.includes('duplicate_invoice_no') ? 'duplicate' : 'checks_failed', report.blocking);
      const ack = new Set(Array.isArray(a.acknowledged_flags) ? (a.acknowledged_flags as string[]) : []);
      const missing = report.flags.filter((f) => !ack.has(f));
      if (missing.length) throw new Refused('flags_not_acknowledged', missing);

      const postingId = `pst_${randomUUID()}`;
      await tx.execute(sql`
        INSERT INTO ap_postings (posting_id, tenant_id, idempotency_key, approval_id, decision_id, vendor_id, invoice_no,
          invoice_date, currency, total_cents, po_ref)
        VALUES (${postingId}, ${opts.tenantId}, ${invoiceKey(values)}, ${approvalId}, ${a.decision_id}, ${values.vendor_id},
          ${values.invoice_no}, ${values.date}, ${values.currency}, ${values.total_cents}, ${values.po_ref})`);
      await tx.execute(sql`
        INSERT INTO ap_entries (posting_id, line_no, account, debit_cents, credit_cents) VALUES
          (${postingId}, 1, 'expense', ${values.total_cents}, 0),
          (${postingId}, 2, 'accounts_payable', 0, ${values.total_cents})`);
      await tx.execute(sql`UPDATE ap_approvals SET used_at = now() WHERE approval_id = ${approvalId}`);
      return { status: 'posted', postingId, decisionId } as const;
    });
  } catch (e) {
    if (e instanceof Refused) result = { status: 'refused', reason: e.reason, blocking: e.blocking, decisionId };
    else if (/duplicate key|unique/i.test(String((e as { message?: string }).message))) result = { status: 'refused', reason: 'duplicate', blocking: [], decisionId };
    else throw e;
  }

  await opts.tracer.record({
    decision_id: decisionId,
    kind: 'output',
    actor: 'system',
    payload:
      result.status === 'refused'
        ? { tool: 'post_invoice', attempt_id: attemptId, status: 'refused', reason: result.reason, blocking: result.blocking }
        : { tool: 'post_invoice', attempt_id: attemptId, status: result.status, posting_id: result.postingId },
    idempotency_key: `${decisionId}:post-result:${attemptId}`,
  });
  await opts.tracer.flush();
  return result;
}
