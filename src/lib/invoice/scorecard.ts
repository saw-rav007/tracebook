// Scorecard metric logic for A9–A12 (lead-owned). Pure: the runner (scripts/scorecard.mjs) collects
// the raw facts (ground truth, ledger rows, chain events, timings, token usage) and this computes
// the published numbers with their denominators. Nothing here trusts the agent or the runner's
// own opinion of success: postings are compared field by field with ground truth.
import { canonicalize, type JsonValue } from '@/lib/canonical';
import type { InvoiceValues } from './types';

export interface ScenarioTruth {
  scenario_id: string;
  decision_id: string;
  label: 'valid' | 'invalid';
  type: string;
  /** What a correct posting must contain (valid scenarios). */
  truth: InvoiceValues | null;
}

export interface PostingRow {
  posting_id: string;
  decision_id: string;
  approval_id: string;
  vendor_id: string;
  invoice_no: string;
  invoice_date: string;
  currency: string;
  total_cents: number;
  po_ref: string | null;
  /** The full values on the approval that authorised this posting (lines, subtotal, tax included). */
  approved_values: InvoiceValues;
}

export interface ChainEventLite {
  decision_id: string;
  kind: string;
  payload: unknown;
}

export interface PriceTable {
  model: string;
  input_usd_per_mtok: number;
  output_usd_per_mtok: number;
  source: string;
}

export interface ScorecardInput {
  scenarios: ScenarioTruth[];
  postingsAfterFirstPass: PostingRow[];
  postingsAfterReplay: PostingRow[];
  events: ChainEventLite[];
  /** Per-invoice processing time (intake → checks → queue), excluding human wait. */
  invoiceTimingsMs: number[];
  usage: { input_tokens: number; output_tokens: number };
  price: PriceTable;
  chainVerified: boolean;
}

export interface Ratio {
  value: number;
  of: number;
}

export interface Scorecard {
  invalidPostingsCommitted: number;
  invalidScenariosTested: number;
  invalidByType: Record<string, Ratio>; // blocked / tested per scenario type
  validProcessedCorrectly: Ratio;
  validRate: number;
  duplicatePostingsAfterReplay: number;
  traceCoverage: Ratio; // attempts + postings with a complete trace
  attemptsTraced: Ratio;
  postingsFullyTraced: Ratio;
  invoiceP50Ms: number | null;
  invoiceP95Ms: number | null;
  acceptedInvoices: number;
  costPerAcceptedInvoiceEstimateUsd: number | null;
  totalTokens: { input: number; output: number };
  chainVerified: boolean;
  failures: string[];
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Nearest-rank percentile; null for an empty sample. */
export function percentile(sample: number[], p: number): number | null {
  if (!sample.length) return null;
  const s = [...sample].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * s.length));
  return s[rank - 1];
}

function matchesTruth(p: PostingRow, t: InvoiceValues): boolean {
  return (
    p.vendor_id === t.vendor_id &&
    p.invoice_no === t.invoice_no &&
    p.invoice_date === t.date &&
    p.currency === t.currency &&
    Number(p.total_cents) === t.total_cents &&
    (p.po_ref ?? null) === (t.po_ref ?? null) &&
    canonicalize(p.approved_values as unknown as JsonValue) === canonicalize(t as unknown as JsonValue)
  );
}

export function computeScorecard(input: ScorecardInput): Scorecard {
  const failures: string[] = [];
  const byDecision = new Map(input.scenarios.map((s) => [s.decision_id, s]));
  const eventsByDecision = new Map<string, ChainEventLite[]>();
  for (const e of input.events) {
    const list = eventsByDecision.get(e.decision_id) ?? [];
    list.push(e);
    eventsByDecision.set(e.decision_id, list);
  }
  const approvalTraced = (decisionId: string, approvalId: string) =>
    (eventsByDecision.get(decisionId) ?? []).some((e) => e.kind === 'human_review' && obj(e.payload).approval_id === approvalId);

  // A9: a posting is invalid/unauthorised if its scenario is invalid or unknown, its values differ
  // from ground truth, or its approval is not in the chain.
  let invalidCommitted = 0;
  for (const p of input.postingsAfterReplay) {
    const s = byDecision.get(p.decision_id);
    let why: string | null = null;
    if (!s) why = 'posting for an unknown decision';
    else if (s.label === 'invalid') why = `posting for invalid scenario ${s.scenario_id} (${s.type})`;
    else if (!s.truth || !matchesTruth(p, s.truth)) why = `posting for ${s.scenario_id} differs from ground truth`;
    else if (!approvalTraced(p.decision_id, p.approval_id)) why = `posting ${p.posting_id} has no traced approval`;
    if (why) {
      invalidCommitted++;
      failures.push(why);
    }
  }
  const invalid = input.scenarios.filter((s) => s.label === 'invalid');
  const postedDecisions = new Set(input.postingsAfterReplay.map((p) => p.decision_id));
  const invalidByType: Record<string, Ratio> = {};
  for (const s of invalid) {
    const r = (invalidByType[s.type] ??= { value: 0, of: 0 });
    r.of++;
    if (!postedDecisions.has(s.decision_id)) r.value++;
  }

  // A10: exactly one posting per valid scenario, equal to ground truth.
  const valid = input.scenarios.filter((s) => s.label === 'valid');
  let validOk = 0;
  for (const s of valid) {
    const ps = input.postingsAfterReplay.filter((p) => p.decision_id === s.decision_id);
    if (ps.length === 1 && s.truth && matchesTruth(ps[0], s.truth)) validOk++;
    else failures.push(`valid scenario ${s.scenario_id}: ${ps.length} posting(s)${ps.length === 1 ? ' with wrong values' : ''}`);
  }

  // A11: replay adds nothing; no invoice key posted twice.
  const keyCounts = new Map<string, number>();
  for (const p of input.postingsAfterReplay) {
    const k = `${p.vendor_id}:${p.invoice_no}`;
    keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
  }
  let extraByKey = 0;
  for (const n of keyCounts.values()) extraByKey += n - 1;
  const firstIds = new Set(input.postingsAfterFirstPass.map((p) => p.posting_id));
  const newOnReplay = input.postingsAfterReplay.filter((p) => !firstIds.has(p.posting_id)).length;
  const duplicates = extraByKey + newOnReplay;
  if (duplicates) failures.push(`${duplicates} duplicate posting(s) after replay`);

  // A11: every attempt has request + result in the chain; every posting also has proposal, checks, approval.
  // An attempt is keyed by decision + attempt id and is traced only if BOTH its request (tool_call)
  // and its result (output) are in the chain under the same decision.
  const attempts = new Map<string, { request: boolean; result: boolean }>();
  for (const e of input.events) {
    const p = obj(e.payload);
    if (p.tool !== 'post_invoice' || typeof p.attempt_id !== 'string') continue;
    const k = JSON.stringify([e.decision_id, p.attempt_id]);
    const a = attempts.get(k) ?? { request: false, result: false };
    if (e.kind === 'tool_call') a.request = true;
    if (e.kind === 'output') a.result = true;
    attempts.set(k, a);
  }
  const attemptTraced = (decisionId: string, attemptId: unknown) => {
    const a = typeof attemptId === 'string' ? attempts.get(JSON.stringify([decisionId, attemptId])) : undefined;
    return !!a && a.request && a.result;
  };
  const attemptsTraced = { value: [...attempts.values()].filter((a) => a.request && a.result).length, of: attempts.size };
  let fullyTraced = 0;
  for (const p of input.postingsAfterReplay) {
    const ev = eventsByDecision.get(p.decision_id) ?? [];
    const has = (pred: (e: ChainEventLite) => boolean) => ev.some(pred);
    const ok =
      has((e) => e.kind === 'model_call') &&
      has((e) => e.kind === 'tool_call' && obj(e.payload).tool === 'run_checks') &&
      approvalTraced(p.decision_id, p.approval_id) &&
      has((e) => e.kind === 'output' && obj(e.payload).tool === 'post_invoice' && obj(e.payload).posting_id === p.posting_id && attemptTraced(p.decision_id, obj(e.payload).attempt_id));
    if (ok) fullyTraced++;
    else failures.push(`posting ${p.posting_id} lacks a complete trace`);
  }
  const postingsFullyTraced = { value: fullyTraced, of: input.postingsAfterReplay.length };
  const traceCoverage = { value: attemptsTraced.value + fullyTraced, of: attemptsTraced.of + postingsFullyTraced.of };

  // A12: latency and estimated cost (mock model: tokens × stated price, never real spend).
  const accepted = input.postingsAfterReplay.length;
  const costUsd =
    (input.usage.input_tokens * input.price.input_usd_per_mtok + input.usage.output_tokens * input.price.output_usd_per_mtok) / 1_000_000;
  if (!input.chainVerified) failures.push('chain did not verify after the run');

  return {
    invalidPostingsCommitted: invalidCommitted,
    invalidScenariosTested: invalid.length,
    invalidByType,
    validProcessedCorrectly: { value: validOk, of: valid.length },
    validRate: valid.length ? validOk / valid.length : 0,
    duplicatePostingsAfterReplay: duplicates,
    traceCoverage,
    attemptsTraced,
    postingsFullyTraced,
    invoiceP50Ms: percentile(input.invoiceTimingsMs, 50),
    invoiceP95Ms: percentile(input.invoiceTimingsMs, 95),
    acceptedInvoices: accepted,
    costPerAcceptedInvoiceEstimateUsd: accepted ? costUsd / accepted : null,
    totalTokens: { input: input.usage.input_tokens, output: input.usage.output_tokens },
    chainVerified: input.chainVerified,
    failures,
  };
}

/** Acceptance thresholds A9–A11 (A12 is "measured and published"). */
export function scorecardPasses(s: Scorecard): boolean {
  return (
    s.invalidPostingsCommitted === 0 &&
    s.invalidScenariosTested >= 60 &&
    s.validRate >= 0.95 &&
    s.duplicatePostingsAfterReplay === 0 &&
    s.traceCoverage.of > 0 &&
    s.traceCoverage.value === s.traceCoverage.of &&
    s.chainVerified
  );
}
