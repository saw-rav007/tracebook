import { getApp } from '@/lib/app';
import { canonicalize } from '@/lib/canonical';
import { checkpointHead } from '@/lib/chain/store';
import { DEMO_AS_OF, invoiceScenarios, reference } from '@/lib/invoice/fixtures';
import { processNextInvoices } from '@/lib/invoice/pipeline';
import { createApproval, postInvoice, recordRejection } from '@/lib/invoice/posting';
import { inReviewQueue, readIntakeDecisions, readyInvoices, receivedHistory } from '@/lib/invoice/queries';
import { makeInProcessTracer } from '@/lib/invoice/tracer';
import { VALUE_FIELDS } from '@/lib/invoice/types';
import { DEMO_TENANT } from '@/lib/tenants';

export async function seedDemo(): Promise<string> {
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
  return `Seeded ${invoices.length} invoices, ${posted} posted (${edits.length} targeted one-field corrections), ${rejected} rejected, ${invoices.filter(inReviewQueue).length} queued; checkpoint ${checkpoint?.seq ?? 'unavailable'}`;
}
