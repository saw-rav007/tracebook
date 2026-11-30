// Server-only: reads bundled emails, signs SDK events, and queries the AP ledger.
import { createHash } from 'node:crypto';
import { getApp } from '@/lib/app';
import { readEvents, type TxDb } from '@/lib/chain/store';
import { DEMO_TENANT } from '@/lib/tenants';
import { MockExtractor } from '@/lib/llm/mock';
import { runChecks } from './checks';
import { DEMO_AS_OF, invoiceScenarios, readInvoice, reference, requireScenario } from './fixtures';
import { ledgerContext } from './posting';
import { applyInvoiceEvents, readIntakeDecisions, receivedHistory } from './queries';
import { makeInProcessTracer } from './tracer';
import { invoiceKey } from './types';

export const extractor = new MockExtractor(new Map(reference.vendors.map((vendor) => [vendor.name, vendor.id])));
const tenantId = DEMO_TENANT.id;
let demoMutation: Promise<unknown> = Promise.resolve();

// Keep inbox and reviewer submissions in order within the app process.
export function runDemoMutation<T>(work: () => Promise<T>): Promise<T> {
  const next = demoMutation.then(work, work);
  demoMutation = next;
  return next;
}

interface Runtime {
  db: TxDb;
  tracer: ReturnType<typeof makeInProcessTracer>;
}

async function appRuntime(): Promise<Runtime> {
  return { db: (await getApp()).db, tracer: makeInProcessTracer() };
}

function header(text: string, label: string) {
  const line = text.split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/).find((line) => line.startsWith(label + ': '));
  if (!line) throw new Error(`Invoice email is missing its ${label} header`);
  return line.slice(label.length + 2);
}

async function processFile(file: string, { db, tracer }: Runtime, decisions: Awaited<ReturnType<typeof readIntakeDecisions>>) {
  const start = performance.now();
  const { decision_id } = requireScenario(file);
  const text = await readInvoice(file);
  const received_at = header(text, 'Date');
  const { seq } = await tracer.record({
    decision_id, kind: 'input', occurred_at: received_at,
    idempotency_key: `${decision_id}:input`,
    payload: {
      file, subject: header(text, 'Subject'), from: header(text, 'From'), received_at,
      text_sha256: createHash('sha256').update(text).digest('hex'), chars: text.length,
    },
  });

  const proposal = await extractor.extractInvoice(text);
  await tracer.recordBatch([
    {
      decision_id, kind: 'model_call', idempotency_key: `${decision_id}:model_call`,
      model: { provider: extractor.provider, name: extractor.name, version: extractor.version, params: { temperature: 0 } },
      payload: proposal,
    },
    {
      decision_id, kind: 'output', idempotency_key: `${decision_id}:output:proposal`,
      payload: { status: 'proposed' },
    },
  ]);
  const ledger = await ledgerContext(db, tenantId);
  const existing = decisions.get(decision_id);
  const ownPosting = existing?.posted ? existing.approvedValues : undefined;
  if (ownPosting?.po_ref) {
    const ref = ownPosting.po_ref;
    ledger.poPostedCents.set(ref, (ledger.poPostedCents.get(ref) ?? 0) - ownPosting.total_cents);
  }
  const ownKey = ownPosting ? invoiceKey(ownPosting) : null;
  const checks = runChecks(proposal.values, {
    reference, asOf: DEMO_AS_OF, poPostedCents: ledger.poPostedCents,
    history: [...ledger.history.filter((prior) => prior.key !== ownKey), ...receivedHistory(decisions, decision_id, seq)],
  });
  const receipts = await tracer.recordBatch([
    {
      decision_id, kind: 'tool_call', idempotency_key: `${decision_id}:checks:1`,
      payload: {
        tool: 'run_checks', results: checks.results.map((result) => ({ ...result })),
        blocking: checks.blocking, flags: checks.flags, postable: checks.postable,
      },
    },
    {
      decision_id, kind: 'output', idempotency_key: `${decision_id}:checks:2`,
      payload: { tool: 'run_checks', status: 'needs_review', reasons: checks.results.filter((r) => !r.ok).map((r) => r.reason) },
    },
  ]);
  const processingMs = performance.now() - start;
  if (!decisions.get(decision_id)?.completedSeq) {
    applyInvoiceEvents(decisions, await readEvents(db, tenantId, {
      decisionId: decision_id, fromSeq: seq, toSeq: receipts[1].seq,
    }));
  }
  return { decisionId: decision_id, proposal, checks, processingMs };
}

export async function processInvoice(file: string, runtime?: Runtime) {
  const context = runtime ?? await appRuntime();
  return processFile(file, context, await readIntakeDecisions(context.db));
}

async function processInbox(runtime: Runtime, limit?: number) {
  const decisions = await readIntakeDecisions(runtime.db);
  const scenarios = limit === undefined ? invoiceScenarios : invoiceScenarios
    .filter((scenario) => !decisions.get(scenario.decision_id)?.completedSeq).slice(0, limit);
  const results = [];
  for (const { file } of scenarios) results.push(await processFile(file, runtime, decisions));
  return results;
}

export async function processNextInvoices() {
  return processInbox(await appRuntime(), 10);
}

export async function replayInbox(runtime?: Runtime) {
  return processInbox(runtime ?? await appRuntime());
}
