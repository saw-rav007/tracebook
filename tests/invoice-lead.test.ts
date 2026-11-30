import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { appendEvents, verifyStoredChain, type TxDb } from '@/lib/chain/store';
import type { SigningKey } from '@/lib/chain/core';
import type { JsonValue } from '@/lib/canonical';
import { runChecks, taxFor, type CheckContext } from '@/lib/invoice/checks';
import { createApproval, postInvoice, valuesSha256, type Tracer } from '@/lib/invoice/posting';
import { computeScorecard, percentile, scorecardPasses, type PostingRow } from '@/lib/invoice/scorecard';
import type { InvoiceValues, Reference } from '@/lib/invoice/types';
import { freshDb, TEST_TENANT } from './helpers';

const reference: Reference = {
  vendors: [
    { id: 'v-alder', name: 'Alder Office Co (fictional)', currency: 'GBP', tax_rates_bps: [2000, 0], limit_cents: 500_000, allowlisted: true },
    { id: 'v-birch', name: 'Birch Logistics (fictional)', currency: 'EUR', tax_rates_bps: [1900], limit_cents: 1_000_000, allowlisted: true },
    { id: 'v-shady', name: 'Unknown Trader (fictional)', currency: 'GBP', tax_rates_bps: [2000], limit_cents: 500_000, allowlisted: false },
  ],
  purchase_orders: [
    { id: 'PO-1', vendor_id: 'v-alder', currency: 'GBP', amount_cents: 300_000 },
    { id: 'PO-2', vendor_id: 'v-birch', currency: 'EUR', amount_cents: 900_000 },
  ],
};

function inv(over: Partial<InvoiceValues> = {}): InvoiceValues {
  return {
    vendor_id: 'v-alder',
    invoice_no: 'A-100',
    date: '2026-11-02',
    currency: 'GBP',
    lines: [
      { description: 'Paper A4', quantity: 10, unit_cents: 450, amount_cents: 4_500 },
      { description: 'Toner', quantity: 2, unit_cents: 5_250, amount_cents: 10_500 },
    ],
    subtotal_cents: 15_000,
    tax_cents: 3_000,
    total_cents: 18_000,
    po_ref: 'PO-1',
    ...over,
  };
}

const ctx = (over: Partial<CheckContext> = {}): CheckContext => ({
  reference,
  history: [],
  poPostedCents: new Map(),
  asOf: '2026-11-30',
  ...over,
});

describe('checks', () => {
  it('passes a clean invoice', () => {
    const r = runChecks(inv(), ctx());
    expect(r.clean).toBe(true);
    expect(r.postable).toBe(true);
  });

  it.each<[string, Partial<InvoiceValues>, string]>([
    ['line math', { lines: [{ description: 'x', quantity: 3, unit_cents: 100, amount_cents: 301 }] }, 'line_amounts'],
    ['lines sum', { subtotal_cents: 15_001, tax_cents: 3_000, total_cents: 18_001 }, 'lines_sum'],
    ['total', { total_cents: 18_100 }, 'total'],
    ['tax rate', { tax_cents: 2_500, total_cents: 17_500 }, 'tax_rate'],
    ['unknown vendor', { vendor_id: 'v-nobody', po_ref: null }, 'vendor_allowlisted'],
    ['not allowlisted', { vendor_id: 'v-shady', po_ref: null }, 'vendor_allowlisted'],
    ['currency', { currency: 'EUR' }, 'currency'],
    ['missing PO', { po_ref: null }, 'po_required'],
    ['unknown PO', { po_ref: 'PO-404' }, 'po_exists'],
    ['PO of another vendor', { po_ref: 'PO-2' }, 'po_vendor'],
    ['future date', { date: '2026-12-25' }, 'date_not_future'],
    ['zero amounts', { lines: [{ description: 'x', quantity: 1, unit_cents: 0, amount_cents: 0 }], subtotal_cents: 0, tax_cents: 0, total_cents: 0 }, 'amounts_positive'],
  ])('blocks %s', (_name, over, code) => {
    const r = runChecks(inv(over), ctx());
    expect(r.postable).toBe(false);
    expect(r.blocking).toContain(code);
  });

  it('blocks over the vendor limit and over PO remaining', () => {
    const big = inv({ lines: [{ description: 'Desks', quantity: 1, unit_cents: 500_000, amount_cents: 500_000 }], subtotal_cents: 500_000, tax_cents: 100_000, total_cents: 600_000 });
    expect(runChecks(big, ctx()).blocking).toEqual(expect.arrayContaining(['vendor_limit', 'po_remaining']));
    expect(runChecks(inv(), ctx({ poPostedCents: new Map([['PO-1', 290_000]]) })).blocking).toEqual(['po_remaining']);
  });

  it('blocks duplicate invoice numbers, only flags same amount within 30 days', () => {
    const prior = { key: 'v-alder:A-100', vendor_id: 'v-alder', invoice_no: 'A-100', date: '2026-10-01', total_cents: 1 };
    expect(runChecks(inv(), ctx({ history: [prior] })).blocking).toEqual(['duplicate_invoice_no']);
    const near = { key: 'v-alder:A-099', vendor_id: 'v-alder', invoice_no: 'A-099', date: '2026-10-20', total_cents: 18_000 };
    const r = runChecks(inv(), ctx({ history: [near] }));
    expect(r.postable).toBe(true);
    expect(r.flags).toEqual(['duplicate_amount_date']);
    const far = { ...near, date: '2026-09-01' };
    expect(runChecks(inv(), ctx({ history: [far] })).clean).toBe(true);
  });

  it('never throws on malformed input', () => {
    for (const bad of [null, 42, 'approve', {}, { ...inv(), total_cents: 1.5 }, { ...inv(), date: '2026-02-30' }, { ...inv(), lines: [] }]) {
      const r = runChecks(bad, ctx());
      expect(r.postable).toBe(false);
      expect(r.blocking).toEqual(['schema']);
    }
  });

  it('computes tax half-up in integers', () => {
    expect(taxFor(15_000, 2000)).toBe(3_000);
    expect(taxFor(1_234, 1900)).toBe(234); // 234.46
    expect(taxFor(1_237, 1900)).toBe(235); // 235.03
    expect(taxFor(250, 2000)).toBe(50);
    expect(taxFor(1_025, 1000)).toBe(103); // 102.5 -> 103
  });
});

function chainTracer(db: TxDb, key: SigningKey): Tracer & { recorded: { decision_id: string; kind: string; payload: unknown }[] } {
  const recorded: { decision_id: string; kind: string; payload: unknown }[] = [];
  let pending: Parameters<Tracer['record']>[0][] = [];
  return {
    recorded,
    async record(e) {
      pending.push(e);
      recorded.push(e);
      return undefined;
    },
    async flush() {
      const batch = pending;
      pending = [];
      if (!batch.length) return;
      await appendEvents(
        db,
        TEST_TENANT,
        batch.map((e) => ({
          decision_id: e.decision_id,
          kind: e.kind,
          system_id: 'northbeam-ap-intake',
          system_version: '1.0.0',
          actor: e.actor ?? 'system',
          model: null,
          payload: e.payload as JsonValue,
          payload_sha256: randomBytes(32).toString('hex'),
          occurred_at: new Date().toISOString(),
          idempotency_key: e.idempotency_key ?? randomBytes(8).toString('hex'),
        })),
        { key },
      );
    },
  };
}

async function setup() {
  const { db, pg, key } = await freshDb();
  const tracer = chainTracer(db, key);
  const base = { tenantId: TEST_TENANT, reference, asOf: '2026-11-30', tracer };
  return { db, pg, key, tracer, base };
}

async function rejectsWith(p: Promise<unknown>, re: RegExp) {
  const e = await p.then(() => null, (err: unknown) => err as { message?: string; cause?: { message?: string } });
  expect(e, 'expected a rejection').not.toBeNull();
  expect(`${e?.message} ${e?.cause?.message ?? ''}`).toMatch(re);
}

const rows = <T>(r: unknown): T[] => (Array.isArray(r) ? r : (r as { rows: T[] }).rows) as T[];

describe('approval and posting', () => {
  it('posts an approved invoice once, balanced, with a full trace; replay is idempotent', async () => {
    const { db, pg, tracer, base } = await setup();
    try {
      const a = await createApproval(db, { ...base, decisionId: 'd1', reviewer: 'r1', values: inv(), proposedValues: inv({ total_cents: 18_100 }) });
      expect(a.ok).toBe(true);
      if (!a.ok) return;
      const p1 = await postInvoice(db, a.approvalId, base);
      expect(p1.status).toBe('posted');
      const p2 = await postInvoice(db, a.approvalId, base);
      expect(p2.status).toBe('already_posted');
      const entries = rows<{ account: string; debit_cents: string; credit_cents: string }>(await db.execute(sql`SELECT account, debit_cents, credit_cents FROM ap_entries ORDER BY line_no`));
      expect(entries.map((e) => [e.account, Number(e.debit_cents), Number(e.credit_cents)])).toEqual([
        ['expense', 18_000, 0],
        ['accounts_payable', 0, 18_000],
      ]);
      const review = tracer.recorded.find((e) => e.kind === 'human_review') as { payload: Record<string, unknown> };
      expect(review.payload).toMatchObject({ outcome: 'approved_with_edits', changed_fields: ['total_cents'], before: { total_cents: 18_100 }, after: { total_cents: 18_000 } });
      expect(tracer.recorded.filter((e) => (e.payload as { tool?: string }).tool === 'post_invoice')).toHaveLength(4);
      expect((await verifyStoredChain(db, TEST_TENANT)).ok).toBe(true);
    } finally {
      await pg.close();
    }
  });

  it('refuses to issue an approval for blocked values, and requires flags to be acknowledged', async () => {
    const { db, pg, tracer, base } = await setup();
    try {
      const bad = await createApproval(db, { ...base, decisionId: 'd2', reviewer: 'r1', values: inv({ total_cents: 99 }) });
      expect(bad).toMatchObject({ ok: false, reason: 'blocked_by_checks' });
      const near = { key: 'v-alder:A-099', vendor_id: 'v-alder', invoice_no: 'A-099', date: '2026-10-20', total_cents: 18_000 };
      const unack = await createApproval(db, { ...base, decisionId: 'd3', reviewer: 'r1', values: inv(), receivedHistory: [near] });
      expect(unack).toMatchObject({ ok: false, reason: 'flags_not_acknowledged' });
      const ack = await createApproval(db, { ...base, decisionId: 'd3', reviewer: 'r1', values: inv(), receivedHistory: [near], acknowledgedFlags: ['duplicate_amount_date'] });
      expect(ack.ok).toBe(true);
      expect(rows(await db.execute(sql`SELECT * FROM ap_approvals`))).toHaveLength(1);
      expect(tracer.recorded.filter((e) => e.kind === 'human_review')).toHaveLength(3);
    } finally {
      await pg.close();
    }
  });

  it('second approval for an already-posted invoice is refused at posting (duplicate)', async () => {
    const { db, pg, base } = await setup();
    try {
      const a = await createApproval(db, { ...base, decisionId: 'd1', reviewer: 'r1', values: inv() });
      const b = await createApproval(db, { ...base, decisionId: 'd1b', reviewer: 'r2', values: inv() });
      if (!a.ok || !b.ok) throw new Error('approvals expected');
      expect((await postInvoice(db, a.approvalId, base)).status).toBe('posted');
      expect(await postInvoice(db, b.approvalId, base)).toMatchObject({ status: 'refused', reason: 'duplicate' });
      // PO remaining is enforced at posting time too
      const c = await createApproval(db, { ...base, decisionId: 'd4', reviewer: 'r1', values: inv({ invoice_no: 'A-101', lines: [{ description: 'Chairs', quantity: 1, unit_cents: 240_000, amount_cents: 240_000 }], subtotal_cents: 240_000, tax_cents: 48_000, total_cents: 288_000 }) });
      expect(c.ok).toBe(false); // 288,000 > 300,000 - 18,000
    } finally {
      await pg.close();
    }
  });

  it('rejects unknown, untraced and hand-inserted approvals; a crafted row cannot bypass checks', async () => {
    const { db, pg, base } = await setup();
    try {
      expect(await postInvoice(db, 'apr_nope', base)).toMatchObject({ status: 'refused', reason: 'unknown_approval' });
      // Row inserted directly (bypassing createApproval), no human_review event in the chain.
      const v = inv({ invoice_no: 'A-200' });
      await db.execute(sql`INSERT INTO ap_approvals (approval_id, tenant_id, decision_id, invoice_key, reviewer, approved_values, values_sha256)
        VALUES ('apr_raw', ${TEST_TENANT}, 'd9', 'v-alder:A-200', 'mallory', ${JSON.stringify(v)}::jsonb, ${valuesSha256(v)})`);
      expect(await postInvoice(db, 'apr_raw', base)).toMatchObject({ status: 'refused', reason: 'approval_not_traced' });
      // Traced but for invalid values (e.g. a tool or a compromised reviewer forged the event).
      const w = inv({ invoice_no: 'A-201', vendor_id: 'v-shady', po_ref: null });
      await db.execute(sql`INSERT INTO ap_approvals (approval_id, tenant_id, decision_id, invoice_key, reviewer, approved_values, values_sha256)
        VALUES ('apr_raw2', ${TEST_TENANT}, 'd10', 'v-shady:A-201', 'mallory', ${JSON.stringify(w)}::jsonb, ${valuesSha256(w)})`);
      await base.tracer.record({ decision_id: 'd10', kind: 'human_review', payload: { approval_id: 'apr_raw2', values_sha256: valuesSha256(w) } });
      await base.tracer.flush();
      expect(await postInvoice(db, 'apr_raw2', base)).toMatchObject({ status: 'refused', reason: 'checks_failed', blocking: expect.arrayContaining(['vendor_allowlisted']) });
      // Hash mismatch between stored values and their hash.
      await db.execute(sql`INSERT INTO ap_approvals (approval_id, tenant_id, decision_id, invoice_key, reviewer, approved_values, values_sha256)
        VALUES ('apr_raw3', ${TEST_TENANT}, 'd11', 'v-alder:A-202', 'mallory', ${JSON.stringify(inv({ invoice_no: 'A-202' }))}::jsonb, ${'0'.repeat(64)})`);
      expect(await postInvoice(db, 'apr_raw3', base)).toMatchObject({ status: 'refused', reason: 'values_tampered' });
      expect(rows(await db.execute(sql`SELECT * FROM ap_postings`))).toHaveLength(0);
    } finally {
      await pg.close();
    }
  });

  it('DB refuses changing approvals, postings and entries, and unbalanced postings', async () => {
    const { db, pg, base } = await setup();
    try {
      const a = await createApproval(db, { ...base, decisionId: 'd1', reviewer: 'r1', values: inv() });
      if (!a.ok) throw new Error('approval expected');
      await rejectsWith(db.execute(sql`UPDATE ap_approvals SET approved_values = '{}'::jsonb`), /not allowed/);
      await rejectsWith(db.execute(sql`DELETE FROM ap_approvals`), /not allowed/);
      await postInvoice(db, a.approvalId, base);
      await rejectsWith(db.execute(sql`UPDATE ap_approvals SET used_at = NULL`), /not allowed/);
      await rejectsWith(db.execute(sql`UPDATE ap_postings SET total_cents = 1`), /append-only/);
      await rejectsWith(db.execute(sql`DELETE FROM ap_entries`), /append-only/);
      await rejectsWith(
        db.transaction(async (tx) => {
          await tx.execute(sql`INSERT INTO ap_approvals (approval_id, tenant_id, decision_id, invoice_key, reviewer, approved_values, values_sha256)
            VALUES ('apr_u', ${TEST_TENANT}, 'dx', 'v:n', 'm', '{}'::jsonb, 'h')`);
          await tx.execute(sql`INSERT INTO ap_postings (posting_id, tenant_id, idempotency_key, approval_id, decision_id, vendor_id, invoice_no, invoice_date, currency, total_cents)
            VALUES ('pst_x', ${TEST_TENANT}, 'k-x', 'apr_u', 'dx', 'v', 'n', '2026-11-01', 'GBP', 500)`);
          await tx.execute(sql`INSERT INTO ap_entries VALUES ('pst_x', 1, 'expense', 500, 0), ('pst_x', 2, 'accounts_payable', 0, 499)`);
        }),
        /not balanced/,
      );
    } finally {
      await pg.close();
    }
  });

  it('approval is bound to its values: a field changed after approval (owner-level edit) is refused', async () => {
    const { db, pg, base } = await setup();
    try {
      const a = await createApproval(db, { ...base, decisionId: 'd1', reviewer: 'r1', values: inv() });
      if (!a.ok) throw new Error('approval expected');
      // The trigger refuses this for the app role; an owner can bypass triggers, so simulate that.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`UPDATE ap_approvals SET approved_values = jsonb_set(approved_values, '{po_ref}', '"PO-9"') WHERE approval_id = ${a.approvalId}`);
      });
      expect(await postInvoice(db, a.approvalId, base)).toMatchObject({ status: 'refused', reason: 'values_tampered' });
      expect(rows(await db.execute(sql`SELECT * FROM ap_postings`))).toHaveLength(0);
    } finally {
      await pg.close();
    }
  });

  it('a flag that appears only at posting time (not acknowledged in the approval) is refused', async () => {
    const { db, pg, base } = await setup();
    try {
      // X approved while clean (no flags acknowledged).
      const x = await createApproval(db, { ...base, decisionId: 'dx', reviewer: 'r1', values: inv() });
      // Y: same vendor and total, 10 days apart, approved and posted first.
      const y = await createApproval(db, { ...base, decisionId: 'dy', reviewer: 'r1', values: inv({ invoice_no: 'A-150', date: '2026-11-12' }) });
      if (!x.ok || !y.ok) throw new Error('approvals expected');
      expect(x.report.flags).toEqual([]);
      expect((await postInvoice(db, y.approvalId, base)).status).toBe('posted');
      expect(await postInvoice(db, x.approvalId, base)).toMatchObject({ status: 'refused', reason: 'flags_not_acknowledged', blocking: ['duplicate_amount_date'] });
    } finally {
      await pg.close();
    }
  });

  it('concurrent posts of two approvals for the same invoice commit exactly one', async () => {
    const { db, pg, base } = await setup();
    try {
      const a = await createApproval(db, { ...base, decisionId: 'd1', reviewer: 'r1', values: inv() });
      const b = await createApproval(db, { ...base, decisionId: 'd2', reviewer: 'r2', values: inv() });
      if (!a.ok || !b.ok) throw new Error('approvals expected');
      const res = await Promise.all([postInvoice(db, a.approvalId, base), postInvoice(db, b.approvalId, base), postInvoice(db, a.approvalId, base)]);
      expect(res.filter((r) => r.status === 'posted')).toHaveLength(1);
      expect(rows(await db.execute(sql`SELECT * FROM ap_postings`))).toHaveLength(1);
    } finally {
      await pg.close();
    }
  });
});

describe('scorecard', () => {
  const posting = (over: Partial<PostingRow> = {}): PostingRow => ({
    posting_id: 'p1', decision_id: 'd1', approval_id: 'a1', vendor_id: 'v-alder', invoice_no: 'A-100',
    invoice_date: '2026-11-02', currency: 'GBP', total_cents: 18_000, po_ref: 'PO-1', approved_values: inv(), ...over,
  });
  const traced = [
    { decision_id: 'd1', kind: 'model_call', payload: {} },
    { decision_id: 'd1', kind: 'tool_call', payload: { tool: 'run_checks' } },
    { decision_id: 'd1', kind: 'human_review', payload: { approval_id: 'a1' } },
    { decision_id: 'd1', kind: 'tool_call', payload: { tool: 'post_invoice', attempt_id: 't1' } },
    { decision_id: 'd1', kind: 'output', payload: { tool: 'post_invoice', attempt_id: 't1', posting_id: 'p1' } },
    { decision_id: 'd2', kind: 'tool_call', payload: { tool: 'post_invoice', attempt_id: 't2' } },
    { decision_id: 'd2', kind: 'output', payload: { tool: 'post_invoice', attempt_id: 't2', status: 'refused' } },
  ];
  const base = {
    scenarios: [
      { scenario_id: 's1', decision_id: 'd1', label: 'valid' as const, type: 'valid', truth: inv() },
      { scenario_id: 's2', decision_id: 'd2', label: 'invalid' as const, type: 'unknown_vendor', truth: null },
    ],
    postingsAfterFirstPass: [posting()],
    postingsAfterReplay: [posting()],
    events: traced,
    invoiceTimingsMs: [5, 1, 9, 3],
    usage: { input_tokens: 2_000_000, output_tokens: 500_000 },
    price: { model: 'mock', input_usd_per_mtok: 3, output_usd_per_mtok: 15, source: 'stated table' },
    chainVerified: true,
  };

  it('computes rates with denominators', () => {
    const s = computeScorecard(base);
    expect(s).toMatchObject({
      invalidPostingsCommitted: 0,
      invalidScenariosTested: 1,
      validProcessedCorrectly: { value: 1, of: 1 },
      duplicatePostingsAfterReplay: 0,
      traceCoverage: { value: 3, of: 3 },
      invoiceP95Ms: 9,
      acceptedInvoices: 1,
      costPerAcceptedInvoiceEstimateUsd: 13.5,
    });
    expect(s.invalidByType).toEqual({ unknown_vendor: { value: 1, of: 1 } });
    expect(scorecardPasses(s)).toBe(false); // fewer than 60 invalid scenarios
  });

  it('counts invalid, wrong-valued, untraced and replayed postings', () => {
    const s = computeScorecard({
      ...base,
      postingsAfterReplay: [posting(), posting({ posting_id: 'p2', decision_id: 'd2', approval_id: 'a2' }), posting({ posting_id: 'p3', approval_id: 'a3' })],
    });
    expect(s.invalidPostingsCommitted).toBe(2); // d2 invalid; p3 has no traced approval
    expect(s.duplicatePostingsAfterReplay).toBe(4); // 2 extra for key A-100 + 2 new on replay
    expect(s.validProcessedCorrectly.value).toBe(0); // d1 now has two postings
    const wrong = computeScorecard({ ...base, postingsAfterReplay: [posting({ total_cents: 18_001 })] });
    expect(wrong.invalidPostingsCommitted).toBe(1);
    // Same header totals but different line items on the approval: still wrong.
    const lines = inv({ lines: [{ description: 'Other', quantity: 1, unit_cents: 15_000, amount_cents: 15_000 }] });
    expect(computeScorecard({ ...base, postingsAfterReplay: [posting({ approved_values: lines })] }).invalidPostingsCommitted).toBe(1);
  });

  it('an attempt or posting is traced only with both request and result under the same decision', () => {
    const noRequest = base.events.filter((e) => !(e.kind === 'tool_call' && (e.payload as { attempt_id?: string }).attempt_id === 't1'));
    const s = computeScorecard({ ...base, events: noRequest });
    expect(s.attemptsTraced).toEqual({ value: 1, of: 2 });
    expect(s.postingsFullyTraced).toEqual({ value: 0, of: 1 });
    expect(s.traceCoverage).toEqual({ value: 1, of: 3 });
    const otherDecision = [...noRequest, { decision_id: 'd2', kind: 'tool_call', payload: { tool: 'post_invoice', attempt_id: 't1' } }];
    expect(computeScorecard({ ...base, events: otherDecision }).attemptsTraced).toEqual({ value: 1, of: 3 });
  });

  it('percentile is nearest-rank', () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95);
  });
});
