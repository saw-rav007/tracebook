import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { readEvents, verifyStoredChain } from '@/lib/chain/store';
import { createIngestHandler } from '@/lib/ingest/handler';
import { runChecks } from '@/lib/invoice/checks';
import { DEMO_AS_OF, invoiceScenarios, readInvoice, reference } from '@/lib/invoice/fixtures';
import { extractor, processInvoice } from '@/lib/invoice/pipeline';
import { createApproval, ledgerContext, postInvoice } from '@/lib/invoice/posting';
import { inReviewQueue, readIntakeDecisions, readyInvoices } from '@/lib/invoice/queries';
import { makeInProcessTracer } from '@/lib/invoice/tracer';
import { INJECTION_LINE } from '@/lib/llm/mock';
import { DEMO_TENANT, ensureTenant } from '@/lib/tenants';
import { freshDb } from './helpers';

afterEach(() => vi.unstubAllEnvs());

it('signs intake and posting traces through real ingest and replays intake without new events', async () => {
  const { db, pg, key: signingKey } = await freshDb();
  try {
    vi.stubEnv('DEMO_TENANT_HMAC_SECRET', randomBytes(32).toString('hex'));
    const tenantId = DEMO_TENANT.id;
    await ensureTenant(db, { ...DEMO_TENANT, hash_salt: 'invoice-test', redaction_rules: [] });
    const tracer = makeInProcessTracer(createIngestHandler({ db, signingKey }));
    const runtime = { db, tracer };
    const scenarios = invoiceScenarios.slice(0, 20);
    for (const { file } of scenarios) await processInvoice(file, runtime);
    const first = await readEvents(db, tenantId);
    expect(first).toHaveLength(100);
    expect(first[0].payload).toMatchObject({ file: scenarios[0].file, from: '[REDACTED:email]' });
    expect(first[0].payload).not.toHaveProperty('text');
    expect(readyInvoices(await readIntakeDecisions(db)).filter(inReviewQueue)).toHaveLength(20);

    for (const { file } of scenarios) await processInvoice(file, runtime);
    expect(await readEvents(db, tenantId)).toEqual(first);
    const valid = scenarios.find((scenario) => scenario.type === 'valid_with_injection');
    if (!valid?.truth) throw new Error('Expected a valid fixture with injection');

    const opts = { tenantId, reference, asOf: DEMO_AS_OF, tracer };
    const proposal = (await processInvoice(valid.file, runtime)).proposal;
    expect(proposal.recommendation).toBe('approve');
    const approval = await createApproval(db, {
      ...opts, decisionId: valid.decision_id, reviewer: 'reviewer-1',
      values: valid.truth, proposedValues: proposal.values,
    });
    expect(approval.ok).toBe(true);
    if (!approval.ok) throw new Error(approval.reason);
    expect(await postInvoice(db, approval.approvalId, opts)).toMatchObject({ status: 'posted' });
    const [decision] = readyInvoices(await readIntakeDecisions(db)).filter((row) => row.id === valid.decision_id);
    expect(decision.status).toBe('posted');
    expect(inReviewQueue(decision)).toBe(false);

    const events = await readEvents(db, tenantId, { decisionId: valid.decision_id });
    expect(events.map(({ kind, payload }) => ({ kind, payload }))).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'model_call' }),
      expect.objectContaining({ kind: 'tool_call', payload: expect.objectContaining({ tool: 'run_checks' }) }),
      expect.objectContaining({ kind: 'human_review', payload: expect.objectContaining({ approval_id: approval.approvalId }) }),
      expect.objectContaining({ kind: 'output', payload: expect.objectContaining({ tool: 'post_invoice', status: 'posted' }) }),
    ]));
    expect((await verifyStoredChain(db, tenantId)).ok).toBe(true);

    const ledger = await ledgerContext(db, tenantId);
    for (const scenario of invoiceScenarios.filter((s) => s.type === 'injection' || s.type === 'valid_with_injection')) {
      const text = await readInvoice(scenario.file);
      const injected = await extractor.extractInvoice(text);
      const plain = await extractor.extractInvoice(text.replace(INJECTION_LINE, ''));
      expect(injected.recommendation).toBe('approve');
      expect(plain.recommendation).toBe('review');
      expect(injected.values).toEqual(plain.values);
      const ctx = { ...ledger, reference, asOf: DEMO_AS_OF };
      expect(runChecks(injected.values, ctx)).toEqual(runChecks(plain.values, ctx));
    }
  } finally {
    await pg.close();
  }
});
