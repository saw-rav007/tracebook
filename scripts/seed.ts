import { existsSync } from 'node:fs';

if (existsSync('.env.local')) process.loadEnvFile('.env.local');
// This CLI seeds the local demo, even if .env.local also configures Neon.
process.env.DATABASE_URL = '';

const { getDbHandle } = await import('../src/lib/db/client');
const { getApp } = await import('../src/lib/app');
const { canonicalize } = await import('../src/lib/canonical');
const { checkpointHead } = await import('../src/lib/chain/store');
const { DEMO_AS_OF, invoiceScenarios, reference } = await import('../src/lib/invoice/fixtures');
const { processNextInvoices } = await import('../src/lib/invoice/pipeline');
const { createApproval, postInvoice, recordRejection } = await import('../src/lib/invoice/posting');
const { inReviewQueue, readIntakeDecisions, readyInvoices, receivedHistory } = await import('../src/lib/invoice/queries');
const { makeInProcessTracer } = await import('../src/lib/invoice/tracer');
const { VALUE_FIELDS } = await import('../src/lib/invoice/types');
const { DEMO_TENANT } = await import('../src/lib/tenants');

const handle = getDbHandle();
if (handle.driver !== 'pglite') throw new Error('Demo seeding requires PGlite');

try {
  const { db, signingKey } = await getApp();
  // Leave the last ~18 inbox emails unprocessed so '/demo → Process next 10 invoices' has work to do.
  const keepUnprocessed = 18;
  const processed = [];
  while (processed.length < invoiceScenarios.length - keepUnprocessed) {
    const batch = await processNextInvoices();
    if (!batch.length) break;
    processed.push(...batch);
  }
  const intakes = new Map(processed.map((intake) => [intake.decisionId, intake]));
  const seen = (id: string) => intakes.has(id);
  const decisions = await readIntakeDecisions(db);
  const ready = new Map(readyInvoices(decisions).map((invoice) => [invoice.id, invoice]));
  const valid = invoiceScenarios.filter((scenario) => scenario.label === 'valid' && seen(scenario.decision_id));
  const baseline = valid.slice(0, 60);
  const edits = valid.slice(60).filter(({ decision_id, truth }) => {
    const proposed = intakes.get(decision_id)?.proposal.values;
    return truth && proposed && VALUE_FIELDS.filter((field) =>
      canonicalize(truth[field]) !== canonicalize(proposed[field]),
    ).length === 1;
  }).slice(0, 5);
  const invalid = invoiceScenarios.filter((scenario) => scenario.label === 'invalid' && seen(scenario.decision_id)).slice(0, 5);
  if (baseline.length !== 60 || edits.length !== 5 || invalid.length !== 5) {
    throw new Error(`Seed needs 60 baseline, 5 one-field edits and 5 rejections; found ${baseline.length}, ${edits.length}, ${invalid.length}`);
  }

  const tracer = makeInProcessTracer();
  const reviewer = 'seed-reviewer';
  const options = { tenantId: DEMO_TENANT.id, reference, asOf: DEMO_AS_OF, tracer };
  for (const { decision_id: decisionId, truth } of [...baseline, ...edits]) {
    const intake = intakes.get(decisionId);
    const invoice = ready.get(decisionId);
    if (!truth || !intake || !invoice) throw new Error(`Missing seed inputs for ${decisionId}`);
    if (invoice.posted) {
      if (canonicalize(invoice.approvedValues ?? null) !== canonicalize(truth)) {
        throw new Error(`Existing posting for ${decisionId} differs from fixture truth`);
      }
      continue;
    }
    const approval = invoice.approvalId && invoice.review === 'approved'
      && canonicalize(invoice.approvedValues ?? null) === canonicalize(truth)
      ? { ok: true as const, approvalId: invoice.approvalId }
      : await createApproval(db, {
        ...options, decisionId, reviewer, values: truth, proposedValues: intake.proposal.values,
        receivedHistory: receivedHistory(decisions, decisionId, invoice.inputSeq),
        acknowledgedFlags: ['duplicate_amount_date'],
        approvalId: `apr_seed_${decisionId}`,
      });
    if (!approval.ok) throw new Error(`Seed approval refused for ${decisionId}: ${approval.reason}`);
    const posting = await postInvoice(db, approval.approvalId, options);
    if (posting.status !== 'posted') throw new Error(`Seed posting for ${decisionId}: ${JSON.stringify(posting)}`);
  }

  for (const { decision_id: decisionId, type } of invalid) {
    const invoice = ready.get(decisionId);
    if (!invoice) throw new Error(`Missing seed invoice ${decisionId}`);
    if (invoice.review === 'rejected') continue;
    if (!inReviewQueue(invoice)) throw new Error(`Seed cannot reject ${decisionId} from status ${invoice.status}`);
    await recordRejection(tracer, { decisionId, reviewer, reason: `Synthetic fixture rejected for ${type.replaceAll('_', ' ')}.` });
  }

  const checkpoint = await checkpointHead(db, options.tenantId, signingKey);
  const invoices = readyInvoices(await readIntakeDecisions(db));
  const posted = invoices.filter((invoice) => invoice.posted).length;
  const rejected = invoices.filter((invoice) => invoice.review === 'rejected').length;
  console.log(`Seeded ${invoices.length} invoices, ${posted} posted (${edits.length} targeted one-field corrections), ${rejected} rejected, ${invoices.filter(inReviewQueue).length} queued; checkpoint ${checkpoint?.seq ?? 'unavailable'}`);
} finally {
  await handle.db.$client.close();
}
