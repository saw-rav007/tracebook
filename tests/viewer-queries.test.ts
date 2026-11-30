import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { GET as exportEvidence } from '@/app/api/export/route';
import { simulateTamper } from '@/app/integrity/simulation';
import { getApp } from '@/lib/app';
import { checkpointHead, readEvents } from '@/lib/chain/store';
import { unzipCanonical, verifyPackBytes } from '@/lib/export/verify.mjs';
import { createIngestHandler } from '@/lib/ingest/handler';
import { DEMO_AS_OF, invoiceScenarios, reference } from '@/lib/invoice/fixtures';
import { processInvoice } from '@/lib/invoice/pipeline';
import { createApproval, POSTING_SYSTEM, postInvoice, recordRejection } from '@/lib/invoice/posting';
import { makeInProcessTracer } from '@/lib/invoice/tracer';
import { getDecision, getIntegritySummary, listDecisions } from '@/lib/queries';
import { DEMO_TENANT, ensureTenant } from '@/lib/tenants';
import { freshDb } from './helpers';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/app', () => ({ getApp: vi.fn() }));

it('aggregates, verifies, and exports the traced invoice decisions', async () => {
  const { db, pg, key: signingKey } = await freshDb();
  const tenantId = DEMO_TENANT.id;
  try {
    vi.stubEnv('DEMO_TENANT_HMAC_SECRET', randomBytes(32).toString('hex'));
    vi.mocked(getApp).mockResolvedValue({ db, signingKey });
    await ensureTenant(db, { ...DEMO_TENANT, hash_salt: 'viewer-test', redaction_rules: [] });
    const tracer = makeInProcessTracer(createIngestHandler({ db, signingKey }));
    const [valid, rejected, pending, ...rest] = invoiceScenarios.slice(0, 12);
    const { proposal } = await processInvoice(valid.file, { db, tracer });
    for (const { file } of [rejected, pending, ...rest]) await processInvoice(file, { db, tracer });
    if (!valid.truth) throw new Error('Expected a valid invoice fixture');

    const opts = { tenantId, reference, asOf: DEMO_AS_OF, tracer };
    const approval = await createApproval(db, {
      ...opts, decisionId: valid.decision_id, reviewer: 'viewer-test',
      proposedValues: proposal.values, values: { ...valid.truth, invoice_no: 'NB-VIEWER-EDIT' },
    });
    if (!approval.ok) throw new Error(approval.reason);
    expect(await postInvoice(db, approval.approvalId, opts)).toMatchObject({ status: 'posted' });
    await recordRejection(tracer, {
      decisionId: rejected.decision_id, reviewer: 'viewer-test', reason: 'Synthetic review rejection.',
    });

    const all = await listDecisions({ system: POSTING_SYSTEM.id });
    expect(all.total).toBe(12);
    const byId = new Map(all.rows.map((row) => [row.decision_id, row]));
    expect(byId.get(valid.decision_id)).toMatchObject({
      status: 'posted', reviewed: true, overridden: true,
      vendor: proposal.values.vendor_id, total_cents: proposal.values.total_cents,
    });
    expect(byId.get(rejected.decision_id)).toMatchObject({ status: 'rejected', reviewed: true, overridden: false });
    expect(byId.get(pending.decision_id)).toMatchObject({ status: 'needs_review', reviewed: false, overridden: false });
    expect(await listDecisions({ outcome: 'posted', overridden: true, q: valid.decision_id.slice(-4) }))
      .toMatchObject({ total: 1, rows: [{ decision_id: valid.decision_id }] });
    expect(await listDecisions({ outcome: 'needs_review', overridden: false })).toMatchObject({ total: 10 });
    expect(await listDecisions({ q: '%' })).toEqual({ rows: [], total: 0 });

    const appearedOn = (await getDecision(valid.decision_id))?.[0].occurred_at.slice(0, 10);
    expect(appearedOn).toBeDefined();
    expect(await listDecisions({ from: appearedOn, to: appearedOn, outcome: 'posted' })).toMatchObject({ total: 1 });
    expect(await getDecision('unknown-decision')).toBeNull();

    const second = await listDecisions({ page: 2, pageSize: 5 });
    expect(second.total).toBe(12);
    expect(second.rows).toEqual(all.rows.slice(5, 10));
    expect(await listDecisions({ page: 4, pageSize: 5 })).toEqual({ rows: [], total: 12 });

    const events = await readEvents(db, tenantId);
    const latest = events[events.length - 1];
    expect(await simulateTamper(db, tenantId, latest.seq - 1, 'truncate'))
      .toMatchObject({ result: { ok: true }, expectedSeq: latest.seq });
    await checkpointHead(db, tenantId, signingKey);
    expect(await getIntegritySummary(tenantId)).toMatchObject({
      head: { seq: latest.seq, hash: latest.hash },
      eventCount: events.length,
      checkpoints: [{ head_hash: latest.hash, key_id: signingKey.keyId }],
      keys: [{ key_id: signingKey.keyId }],
    });
    expect(await simulateTamper(db, tenantId, latest.seq - 1, 'truncate'))
      .toMatchObject({ result: { ok: false, firstBadSeq: latest.seq, kind: 'truncated' } });
    expect(await simulateTamper(db, tenantId, 1, 'forge'))
      .toMatchObject({ result: { ok: false, firstBadSeq: latest.seq, kind: 'bad_checkpoint' } });
    expect(await readEvents(db, tenantId)).toEqual(events);

    const url = 'http://localhost/api/export';
    expect((await exportEvidence(new Request(`${url}?from=2026-11-30&to=2026-11-29`))).status).toBe(400);
    const from = events[0].received_at.slice(0, 10);
    const to = latest.received_at.slice(0, 10);
    const download = await exportEvidence(new Request(`${url}?from=${from}&to=${to}`));
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toBe('application/zip');
    expect(download.headers.get('content-disposition')).toMatch(/^attachment; filename="tracebook-/);
    const zip = Buffer.from(await download.arrayBuffer());
    expect(verifyPackBytes(zip, { expectKey: signingKey.keyId })).toMatchObject({ ok: true });
    const jsonl = unzipCanonical(zip).find(({ name }) => name === 'events.jsonl');
    expect(jsonl?.data.toString('utf8').trim().split('\n')).toHaveLength(events.length);
  } finally {
    vi.unstubAllEnvs();
    vi.mocked(getApp).mockReset();
    await pg.close();
  }
});
