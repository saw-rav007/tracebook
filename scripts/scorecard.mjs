import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { tsImport } from 'tsx/esm/api';

const root = new URL('../', import.meta.url);
const load = (path) => tsImport('../src/lib/' + path + '.ts', import.meta.url);
process.env.DEMO_TENANT_HMAC_SECRET ||= randomBytes(32).toString('hex');
const [
  { createMemoryDb }, { migrateDb }, { readEvents, registerSigningKey, verifyStoredChain },
  { loadSigningKey }, { createIngestHandler }, { DEMO_TENANT, ensureTenant },
  { fixtureSeed, invoiceScenarios, reference, DEMO_AS_OF }, { extractor, replayInbox },
  { makeInProcessTracer }, { readIntakeDecisions, receivedHistory }, { createApproval, postInvoice },
  { computeScorecard, scorecardPasses },
] = await Promise.all([
  load('db/client'), load('db/migrate'), load('chain/store'), load('chain/core'),
  load('ingest/handler'), load('tenants'), load('invoice/fixtures'), load('invoice/pipeline'),
  load('invoice/tracer'), load('invoice/queries'), load('invoice/posting'), load('invoice/scorecard'),
]);

const price = {
  model: 'mock northbeam-extractor-mock v1 priced as a mid-size hosted model',
  input_usd_per_mtok: 3,
  output_usd_per_mtok: 15,
  source: 'illustrative list price assumption stated in the scorecard; not real spend',
};

const { db, pg } = createMemoryDb();
const tenantId = DEMO_TENANT.id;
try {
  await migrateDb(db, 'pglite');
  const privateKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' });
  const signingKey = loadSigningKey(privateKey.toString('base64'));
  await registerSigningKey(db, signingKey);
  await ensureTenant(db, { ...DEMO_TENANT, hash_salt: randomBytes(32).toString('hex'), redaction_rules: [] });
  const tracer = makeInProcessTracer(createIngestHandler({ db, signingKey }));
  const opts = { tenantId, reference, asOf: DEMO_AS_OF, tracer };
  const replayApprovals = new Map();

  async function review(intakes) {
    const decisions = await readIntakeDecisions(db);
    for (const [index, scenario] of invoiceScenarios.entries()) {
      const intake = intakes[index];
      if (intake.decisionId !== scenario.decision_id) throw new Error('Inbox and reviewer order differ');
      const { proposal, decisionId, checks } = intake;
      const { inputSeq } = decisions.get(decisionId);
      const approvalOptions = {
        ...opts, decisionId, reviewer: 'scorecard-reviewer', proposedValues: proposal.values,
        // Valid: approve ground truth. Invalid: try to approve the invoice exactly as written (truth),
        // falling back to the agent's proposal, to prove code blocks it either way.
        values: scenario.truth ?? proposal.values,
        receivedHistory: receivedHistory(decisions, decisionId, inputSeq),
        acknowledgedFlags: scenario.type === 'valid_flagged' ? checks.flags : [],
      };
      const approval = await createApproval(db, approvalOptions);
      if (scenario.type !== 'replayed_approval') {
        if (approval.ok) await postInvoice(db, approval.approvalId, opts);
        else if (scenario.label === 'invalid' && scenario.truth) {
          const second = await createApproval(db, { ...approvalOptions, values: proposal.values });
          if (second.ok) await postInvoice(db, second.approvalId, opts);
        }
        continue;
      }
      if (!approval.ok) {
        const earlier = replayApprovals.get(decisionId);
        if (earlier) await postInvoice(db, earlier, opts);
        continue;
      }
      // Issue the second approval before the first post so posting itself exercises the duplicate guard.
      const second = await createApproval(db, approvalOptions);
      replayApprovals.set(decisionId, approval.approvalId);
      await postInvoice(db, approval.approvalId, opts);
      await postInvoice(db, approval.approvalId, opts);
      if (second.ok) await postInvoice(db, second.approvalId, opts);
    }
    for (let i = 1; i <= 5; i++) await postInvoice(db, 'apr_scorecard_unknown_' + i, opts);
  }

  async function postings() {
    const result = await db.execute(sql`
      SELECT p.posting_id, p.decision_id, p.approval_id, p.vendor_id, p.invoice_no, a.approved_values,
        to_char(p.invoice_date, 'YYYY-MM-DD') AS invoice_date, p.currency, p.total_cents, p.po_ref
      FROM ap_postings p JOIN ap_approvals a ON a.approval_id = p.approval_id
      WHERE p.tenant_id = ${tenantId} ORDER BY p.posting_id`);
    return result.rows.map((row) => ({ ...row, total_cents: Number(row.total_cents) }));
  }

  const first = await replayInbox({ db, tracer });
  await review(first);
  const postingsAfterFirstPass = await postings();
  await review(await replayInbox({ db, tracer }));
  const postingsAfterReplay = await postings();
  const chainVerified = (await verifyStoredChain(db, tenantId)).ok;
  const events = (await readEvents(db, tenantId)).map(({ decision_id, kind, payload }) => ({ decision_id, kind, payload }));
  const usage = first.reduce((sum, { proposal }) => ({
    input_tokens: sum.input_tokens + proposal.usage.input_tokens,
    output_tokens: sum.output_tokens + proposal.usage.output_tokens,
  }), { input_tokens: 0, output_tokens: 0 });
  const scorecard = computeScorecard({
    scenarios: invoiceScenarios, postingsAfterFirstPass, postingsAfterReplay, events, chainVerified,
    invoiceTimingsMs: first.map(({ processingMs }) => processingMs), usage, price,
  });
  const passes = scorecardPasses(scorecard);
  const commit = execFileSync('git', ['-c', 'safe.directory=' + process.cwd().replaceAll('\\', '/'), 'rev-parse', '--short', 'HEAD'], {
    cwd: root, encoding: 'utf8',
  }).trim();
  const valid = invoiceScenarios.filter((scenario) => scenario.label === 'valid').length;
  const proof = {
    generatedAt: new Date().toISOString(), commit, seed: fixtureSeed,
    model: { provider: extractor.provider, name: extractor.name, version: extractor.version },
    scenarioCounts: { total: invoiceScenarios.length, valid, invalid: invoiceScenarios.length - valid },
    price, scorecard, passes,
  };
  mkdirSync(new URL('proof/', root), { recursive: true });
  writeFileSync(new URL('proof/scorecard.json', root), JSON.stringify(proof, null, 2) + '\n');
  const { validProcessedCorrectly: correct, traceCoverage: trace } = scorecard;
  console.log(
    `Scorecard ${passes ? 'PASS' : 'FAIL'} | invalid postings ${scorecard.invalidPostingsCommitted}/${scorecard.invalidScenariosTested} | valid correct ${correct.value}/${correct.of} | replay duplicates ${scorecard.duplicatePostingsAfterReplay} | trace ${trace.value}/${trace.of} | p95 ${scorecard.invoiceP95Ms?.toFixed(2)} ms | estimated USD/accepted ${scorecard.costPerAcceptedInvoiceEstimateUsd?.toFixed(6)}`,
  );
  if (!passes) process.exitCode = 1;
} finally {
  await pg.close();
}
