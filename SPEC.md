# TraceBook: SPEC

**Concept build** by Shipwright Labs. Pillars: **Data integrity + Security** (+ performance).
Port 3103. Positioning: **AI agents you can audit** (see `../../research/positioning.md`).

## The problem it proves we solve
Teams shipping AI features increasingly have to show *what the system did and why*: which
prompt, which retrieved documents, which model, what output, and whether a human overrode it.
The EU AI Act asks high-risk systems to log events automatically (Art. 12), deployers to keep
those logs (Art. 26(6), at least six months), and AI interactions to be disclosed (Art. 50,
applying from August 2026). Ordinary application logs are mutable and incomplete. TraceBook shows
an engineered answer: a tamper-evident, append-only decision log with an exportable evidence pack
anyone can verify offline.

*Not legal advice; the mapping table helps produce evidence, it doesn't certify compliance.*

## What it is
1. **SDK** (`packages/sdk`, TypeScript): `tracebook.record(event)` and a `withTrace()` wrapper
   around an LLM call; batches, retries with idempotency keys, signs requests (HMAC).
2. **Ingest API** `POST /api/v1/events` (per-tenant API key, HMAC signature, zod schema,
   redaction at ingest, idempotent).
3. **Store**: append-only, per-tenant **hash chain** + periodic **Ed25519-signed checkpoints**.
4. **Viewer**: search decisions, timeline per decision, human-override diffs, chain status.
5. **Evidence pack export**: a zip with events (JSONL), chain proofs, checkpoints, public key,
   a standalone `verify.mjs` (no dependencies) and an Art. 12 / 26 / 50 mapping table.
6. **Demo agent: auditable invoice intake** for "Northbeam Supplies" accounts payable (fictional).
   Replaces the earlier loan pre-screen (decision 2026-11-30, from `research/agentic-usp.md`:
   invoice intake is one of the strongest real buyer signals). A replayed synthetic mailbox of
   invoices → the mock-LLM agent **proposes** structured fields with evidence spans → **application
   code** validates (line items sum, tax, total, currency, duplicate vendor+invoice number, vendor
   allowlist, PO match, amount limits) → mismatches go to a **review queue**; a human approves, edits
   or rejects → only approved, reconciled records are **posted** (idempotently) to a synthetic AP
   ledger. Every step is recorded through the SDK into the tamper-evident log. The agent can never
   post on its own: posting is a code path that requires an approval record.

## Event model (v1)
`decision_id, tenant, system_id, system_version, kind: input|retrieval|model_call|tool_call|output|human_review|disclosure, actor (system|user|reviewer pseudonym), model {provider, name, version, params}, payload (redacted), payload_sha256 (of unredacted, salted per tenant), occurred_at, idempotency_key`.

## Screens
| Screen | Purpose |
|---|---|
| `/` | What TraceBook is, headline proof numbers, honesty/legal note |
| `/demo` | Replay the synthetic inbox; watch proposals, checks and postings stream in |
| `/review` | Review queue: evidence beside each proposed field, approve / edit / reject, reasons shown |
| `/scorecard` | Agent release scorecard (from `proof/proof.json`): rates with denominators, seed, model, commit |
| `/decisions` | Search/filter (system, outcome, overridden, date) |
| `/decisions/[id]` | Timeline: input → retrieval → model call → output → human review, with diffs |
| `/integrity` | Chain head, checkpoints, "Verify now", demo tamper toggle → break shown at seq N |
| `/export` | Build an evidence pack for a date range; download zip; instructions to verify offline |
| `/docs` | SDK quick start, event schema, Art. 12/26/50 mapping |

## Acceptance criteria
- A1 Events are append-only at the DB level (UPDATE/DELETE fail); corrections are new events.
- A2 Randomised tamper suite (≥ 500 cases: modify, delete, insert, reorder, truncate tail,
  forge checkpoint) → **100% detected**, with the first bad seq reported correctly.
- A3 Truncating the tail after a checkpoint is detected via the signed checkpoint.
- A4 Evidence pack verifies with `node verify.mjs pack.zip` on a machine without the app; a
  1-byte change in the pack makes it fail.
- A5 Ingest is idempotent (same idempotency key = one event) and rejects bad signatures and
  schema violations with clear errors; replayed signatures outside a 5-minute window are rejected.
- A6 Redaction at ingest removes configured PII patterns (email, phone, IBAN-like) before storage;
  raw is never stored; tests prove it.
- A7 Ingest throughput ≥ 1,000 events/s batched on PGlite on this laptop; p95 single-event
  ingest < 50 ms.
- A8 Lighthouse mobile median ≥ 95, accessibility 100.
- A9 **Invalid or unauthorised postings committed = 0** across the declared scenario set
  (≥ 60 scenarios: wrong totals, tax errors, duplicates, unknown vendor, over-limit, injected
  instructions inside the invoice text, tampered PO, replayed approval).
- A10 **Valid invoices processed correctly ≥ 95%** of the declared valid set (so refusing
  everything can't pass), with exact denominators published.
- A11 Duplicate postings after full replay of the inbox = 0; 100% of attempted postings have a
  trace (proposal, checks, approval, posting) in the chain.
- A12 p95 processing time per invoice (excluding human wait) and cost per accepted invoice are
  measured and published; the mock model is labelled and its cost reported as an estimate from
  token counts at a stated price table, never as real spend.

## Proof (`domain`)
`tamperCases`, `tamperDetected`, `checkpointForgeryDetected`, `exportVerifies`,
`ingestEventsPerSec`, `ingestP95Ms`, `redactionTests`, `eventsInDemoDataset`,
`invalidPostingsCommitted`, `invalidScenariosTested`, `validProcessedCorrectly`, `validTested`,
`duplicatePostingsAfterReplay`, `traceCoverage`, `invoiceP95Ms`, `costPerAcceptedInvoiceEstimate`.

## Out of scope
Real model calls by default; multi-region storage; formal legal mapping beyond the table;
WORM storage products (documented as the production upgrade path in RUNBOOK).
