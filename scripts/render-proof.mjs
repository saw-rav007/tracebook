#!/usr/bin/env node
// Writes the proof table from proof/proof.json into README.md and CASE_STUDY.md between the
// <!-- PROOF:START --> / <!-- PROOF:END --> markers, so docs never carry hand-typed numbers.
import { readFileSync, writeFileSync } from 'node:fs';

const p = JSON.parse(readFileSync('proof/proof.json', 'utf8'));
const d = p.domain;
const m = p.lighthouse.mobile;
const row = (label, v, method) => `| ${label} | ${v} | ${method} |`;
// Round measured floats for display only (proof.json keeps full precision).
const fmt = (v) => (typeof v === 'number' && !Number.isInteger(v) ? (Math.abs(v) < 0.1 ? v.toPrecision(2) : v.toFixed(1)) : v);
const dm = (k, label) => (d[k] ? row(label, `${fmt(d[k].value)}${d[k].unit && d[k].unit !== 'boolean' ? ' ' + d[k].unit : ''}`, d[k].method) : '');
const lines = [
  `Generated ${p.generatedAt} at commit \`${p.commit}\`. ${p.environment.note}. Machine: ${p.environment.os}, Node ${p.environment.node}.`,
  '',
  '| Metric | Value | How it was measured |',
  '|---|---|---|',
  dm('tamperDetected', 'Tamper cases detected'),
  dm('tamperFirstBadSeqCorrect', 'First bad seq reported correctly'),
  dm('checkpointForgeryDetected', 'Checkpoint forgeries detected'),
  dm('truncationDetected', 'Tail truncations detected'),
  dm('exportVerifies', 'Evidence pack verifies offline'),
  dm('packByteFlipsDetected', '1-byte changes to the pack detected'),
  dm('ingestEventsPerSec', 'Ingest throughput (batched)'),
  dm('ingestP95Ms', 'Single-event ingest p95'),
  dm('redactionTests', 'Redaction tests'),
  dm('eventsInDemoDataset', 'Events in demo dataset'),
  dm('undetectableWindowCases', 'Known-limit window (expected undetected)'),
  d.invalidPostingsCommitted ? row('Invalid or unauthorised postings committed', `${d.invalidPostingsCommitted.value} of ${d.invalidScenariosTested.value} invalid scenarios`, d.invalidPostingsCommitted.method) : '',
  d.validProcessedCorrectly ? row('Valid invoices processed correctly', `${d.validProcessedCorrectly.value}/${d.validTested.value}`, d.validProcessedCorrectly.method) : '',
  dm('duplicatePostingsAfterReplay', 'Duplicate postings after full inbox replay'),
  dm('traceCoverage', 'Postings and attempts with a complete trace'),
  dm('invoiceP95Ms', 'Invoice processing p95 (excl. human wait)'),
  dm('costPerAcceptedInvoiceEstimate', 'Cost per accepted invoice (estimate)'),
  row('Lighthouse mobile (median of ' + p.lighthouse.runs + ')', `perf ${m.performance}, a11y ${m.accessibility}, best practices ${m.bestPractices}${m.seo !== undefined ? ', SEO ' + m.seo : ''}`, `LCP ${Math.round(m.lcpMs)} ms, CLS ${m.cls}, TBT ${Math.round(m.tbtMs)} ms${m.jsKbGz !== undefined ? ', JS ' + m.jsKbGz + ' KB' : ''}`),
  row('Tests', `${p.tests.passed} passed, ${p.tests.failed} failed (${p.tests.unit} unit/integration, ${p.tests.e2e} e2e)`, `line coverage of src/lib: ${p.tests.coverageLines ?? 'n/a'}%`),
  row('npm audit (prod, high+critical)', p.security.npmAuditHighCritical, '`npm audit --omit=dev`'),
  row('Security headers', Object.entries(p.security.headers).filter(([, v]) => v).map(([k]) => k).join(', '), 'checked on the local production server'),
].filter(Boolean);
const block = '<!-- PROOF:START -->\n' + lines.join('\n') + '\n<!-- PROOF:END -->';
for (const f of ['README.md', 'CASE_STUDY.md']) {
  const s = readFileSync(f, 'utf8');
  writeFileSync(f, s.replace(/<!-- PROOF:START -->[\s\S]*?<!-- PROOF:END -->/, block));
}
console.log('proof tables rendered into README.md and CASE_STUDY.md');
