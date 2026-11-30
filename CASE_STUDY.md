# Case study: TraceBook (concept build)

**Shipwright Labs concept build.** No client commissioned this. "Northbeam Supplies" and its vendors
are fictional, every record is synthetic and the AI is a mock model. Not legal advice.

## Problem
Companies letting AI agents act on money (here: an accounts-payable agent that reads invoice
emails and proposes postings) are asked to show what the agent did: the input, the model and
parameters, what it proposed, which checks ran, who approved, what was posted, and that the agent
could not post on its own. Invoice intake is usually not an Annex III "high-risk" use under the
EU AI Act; the same evidence trail serves finance controls and audit, and is the pattern a
high-risk system needs. The Act expects automatic logging (Art. 12), deployer log
retention of at least six months (Art. 26(6)) and AI-interaction disclosure (Art. 50, from
2 August 2026). Typical application logs can be edited by anyone with database access and can't
be handed to an outsider with any guarantee that they are complete and unchanged.

## What we built
- A TypeScript SDK that records each step around an LLM call, batches, retries with idempotency
  keys and signs requests (HMAC-SHA256, 5-minute replay window).
- An ingest API that authenticates in constant time, validates with zod, redacts emails, phone
  numbers and IBAN-like strings *before* storage, and stores a salted hash of the original payload.
- A Postgres store that refuses UPDATE/DELETE/TRUNCATE by trigger, links every event into a
  per-tenant SHA-256 hash chain over RFC 8785 canonical JSON, and seals it with Ed25519-signed
  checkpoints.
- A viewer (decision timelines with human-override diffs, chain status, a simulated tamper demo)
  and an evidence-pack export whose standalone `verify.mjs` checks everything offline.
- The demo agent: mock extraction with evidence spans, deterministic checks in integer cents, a
  review queue, single-use approvals bound to the approved values, and one posting path that
  re-checks everything and refuses without a traced approval. A scorecard replays ~200 labelled
  synthetic invoices (78 invalid across 13 types, including prompt injection) and publishes the
  rates with denominators.

## Proof
<!-- PROOF:START -->
Generated 2026-11-30T20:40:46.707Z at commit `6a7c98e`. local production build (next start), PGlite in-process, Lighthouse 12.6.0 simulated mobile, median of 5. Machine: Windows_NT 10.0.26300 x64, 11th Gen Intel(R) Core(TM) i5-11320H @ 3.20GHz, 16 GB, Node v22.14.0.
| Metric | Value | How it was measured |
|---|---|---|
| Tamper cases detected | 1000 cases | Counted detectable tamper cases rejected by the verifier. |
| First bad seq reported correctly | 1000 cases | Compared each detected case’s reported first bad sequence with the expected sequence. |
| Checkpoint forgeries detected | 293 cases | Counted checkpoint forgery cases rejected by the verifier. |
| Tail truncations detected | 59 cases | Counted detected signed-tail truncations across 59 cases. |
| Evidence pack verifies offline | true | Ran the exported standalone verifier in a fresh temporary directory with a pinned signing key and an environment containing only PATH. |
| 1-byte changes to the pack detected | 200 cases | Verified 200 independent single-byte changes spread across the ZIP and its final 22 bytes in process. |
| Ingest throughput (batched) | 5648.1 events/s | Took the faster of the one-sender (5648.1 events/s) and four-sender (3907.5 events/s) measurements, each timed over 40 batches of 500 accepted events after two warm-up batches. |
| Single-event ingest p95 | 19.1 ms | Measured the nearest-rank 95th percentile of 300 sequential single-event HTTP round trips. |
| Redaction tests | 38 tests | Counted Vitest assertion results in tests/redaction.test.ts. |
| Events in demo dataset | 1100 events | Read the head sequence from the full demo export manifest before ingesting benchmark events. |
| Known-limit window (expected undetected) | 12/12 undetected (expected) cases | owner-level rewrite of events newer than the last checkpoint before any signed head covers them, then export; a known limit, never counted as detected |
| Invalid or unauthorised postings committed | 0 of 78 invalid scenarios | Checked committed postings for invalid scenarios, deviations from truth, and missing traced approvals. |
| Valid invoices processed correctly | 120/120 | Counted valid scenarios with exactly one posting matching fixture truth. |
| Duplicate postings after full inbox replay | 0 postings | Counted extra postings after replaying the full synthetic inbox and scripted reviews. |
| Postings and attempts with a complete trace | 268/268 traces | Counted complete traces for posting attempts and committed postings in the scorecard. |
| Invoice processing p95 (excl. human wait) | 48.1 ms | Measured the 95th percentile of initial invoice processing time through proposal and checks, excluding reviewer wait. |
| Cost per accepted invoice (estimate) | 0.0057 USD (estimate) | Priced mock northbeam-extractor-mock v1 usage (21749 input and 41176 output tokens) at the scorecard’s illustrative rates of USD 3 per million input and USD 15 per million output tokens, then divided by 120 accepted invoices to estimate cost without real spend. |
| Lighthouse mobile (median of 5) | perf 100, a11y 100, best practices 96, SEO 90 | LCP 1768 ms, CLS 0, TBT 63 ms, JS 108.1 KB |
| Tests | 224 passed, 0 failed (208 unit/integration, 16 e2e) | line coverage of src/lib: 92.41% |
| npm audit (prod, high+critical) | 0 | `npm audit --omit=dev` |
| Security headers | content-security-policy, strict-transport-security, x-content-type-options, referrer-policy, permissions-policy, x-frame-options, csp-strict | checked on the local production server |
<!-- PROOF:END -->

## What this does not prove (honest limits)
- It is not a compliance product. The Art. 12/26/50 table maps evidence to articles; whether those
  articles apply and are satisfied is a legal question.
- Triggers stop mistakes and least-privileged roles, not a database owner. Owner-level changes are
  *detected* (chain + checkpoints), not prevented. Events newer than the latest checkpoint are
  covered by the chain alone until a signed head (every 500 events, hourly, on every export)
  covers them; an owner-level rewrite inside that window is undetectable unless a signed head
  was held outside the database.
- An evidence pack proves integrity only against a signing key you trust: pin the key id obtained
  out of band (`--expect-key`).
- Pattern-based redaction misses free-text personal data such as names and addresses.
- The extractor is a mock: the scorecard proves the *controls* (nothing invalid gets posted, valid
  invoices go through), not the extraction accuracy of any real model. Cost is an estimate.
- Measured on one laptop with PGlite (Postgres compiled to WebAssembly, in-process). Neon
  production performance and the Vercel deployment were not measured or verified.
