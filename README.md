# TraceBook (concept build)

A tamper-evident, append-only decision log for AI features, with evidence packs anyone can verify
offline. Built by Shipwright Labs as a **concept build**: "Northbeam Supplies" and all its vendors
are fictional, every record is synthetic and the AI extractor is a deterministic mock model.

> **Not legal advice.** TraceBook helps you *produce evidence* about what an AI system did. It does
> not certify that anything complies with the EU AI Act or any other law.

## The problem, in 60 seconds
Teams shipping AI features increasingly have to show *what the system did and why*: which input,
which retrieved documents, which model and parameters, what output, and whether a human overrode
it. The EU AI Act asks high-risk systems to log events automatically (Art. 12), deployers to keep
those logs for at least six months (Art. 26(6)), and people to be told when they interact with AI
(Art. 50, applying from 2 August 2026). Ordinary application logs are mutable, incomplete and
impossible to hand to an outsider with any guarantee.

TraceBook records every step through a small SDK, signs each request, redacts personal data at
ingest, appends events to a per-tenant **SHA-256 hash chain** inside Postgres (UPDATE/DELETE refused
by triggers), seals the chain with **Ed25519-signed checkpoints**, and exports a zip that a
standalone `verify.mjs` (no dependencies, no network) checks end to end. Change one byte and it fails.

## Architecture
```mermaid
flowchart LR
  subgraph App["Your AI feature (here: Northbeam AP invoice intake, mock LLM)"]
    SDK["@tracebook/sdk<br/>record() / withTrace()<br/>batch 50 or 1 s, retries,<br/>idempotency keys, HMAC"]
  end
  SDK -- "POST /api/v1/events<br/>X-TB-Key, X-TB-Timestamp,<br/>X-TB-Signature (±300 s)" --> Ingest
  subgraph Server["Next.js route handlers"]
    Ingest["Ingest: HMAC (constant-time) → zod →<br/>redact PII → salted payload_sha256 → append"]
    Writer["Chain writer<br/>pg_advisory_xact_lock per tenant<br/>hash_n = SHA-256(prev ‖ JCS(event))"]
    CP["Checkpoints<br/>Ed25519(JCS{tenant, seq, head, signed_at, key_id})<br/>every 500 events / hourly / on export"]
    Export["Evidence pack builder"]
  end
  Ingest --> Writer --> DB[("Postgres<br/>events, checkpoints, signing_keys<br/>append-only triggers")]
  Writer --> CP --> DB
  DB --> Viewer["Viewer: /decisions, /integrity"]
  DB --> Export --> Zip["pack.zip: events.jsonl, checkpoints.json,<br/>public-keys.json, signed manifest.json,<br/>MAPPING.md, verify.mjs"]
  Zip --> Auditor["Auditor, offline:<br/>node verify.mjs pack.zip --expect-key tb-…"]
```

Key design choices:
- **RFC 8785 (JCS)** canonical JSON for everything hashed or signed (`src/lib/canonical.ts`, tested
  against the RFC's published vectors).
- **Append-only at the DB level** (`drizzle/0001_append_only.sql`): UPDATE, DELETE and TRUNCATE
  raise; an INSERT must extend the chain head (seq = head + 1, prev_hash = head hash).
- **Detect what can't be prevented**: a superuser can bypass triggers, so the verifier recomputes
  the chain and checks signed checkpoints, and reports the *first bad seq* and the kind of break
  (modified, missing, inserted, reordered, truncated, bad_checkpoint).
- **Evidence pack is byte-exact**: entries are stored (uncompressed) with fixed metadata; the
  verifier rebuilds the zip from its contents and requires identical bytes, then checks the signed
  manifest, every file hash, the chain and the checkpoints.
- **Redaction before storage**: emails, phone numbers and IBAN-like strings (plus per-tenant
  rules) are replaced before anything is written; the raw payload is never stored.
  `payload_sha256` is a salted hash of the unredacted payload so the data owner can later prove a
  copy matches.

## The demo: an auditable invoice-intake agent
Northbeam Supplies (fictional) receives invoices by email. A mock-LLM agent **proposes** structured
fields (vendor, number, date, currency, lines, subtotal, tax, total, PO) with the evidence span for
each; **application code** checks them in integer cents (line maths, lines = subtotal, subtotal + tax
= total, tax rate allowed for the vendor, vendor allowlist, currency, PO exists / same vendor / amount
within PO remaining, per-vendor limit, duplicate vendor + invoice number, same amount within 30 days);
a human approves, edits or rejects on `/review`; only `postInvoice` writes the synthetic AP ledger,
and only with a single-use approval that is already in the chain and bound to the exact approved
values, with every check re-run inside the posting transaction. Invoice text that tells the AI to
"approve" changes the model's opinion, never the checks. `npm run scorecard` replays the whole inbox
with a scripted reviewer that also tries to approve every invalid invoice, then publishes A9–A12
with denominators on `/scorecard`.

## Stated limits (read these before relying on it)
- **Tampering after the last checkpoint is caught only by a signed head taken earlier and held
  elsewhere.** An attacker with database-owner rights who rewrites events newer than the latest
  signed checkpoint, *before* any signed head covers them, leaves a chain that is internally
  consistent; a later export would even sign the forged head. Only a previously exported pack or an
  externally held checkpoint shows the difference. The tamper suite reports these cases separately
  as `undetectableWindowCases` (expected: undetected) and never counts them as detected.
  Mitigation: checkpoints every 500 events, at least hourly while traffic flows and on every
  export, and in production publishing/anchoring each checkpoint outside the database (for example
  object storage with object lock); see RUNBOOK.md.
- **A rewrite inside a checkpointed range is localised to a checkpoint, not an event**: if an
  attacker re-hashes everything after seq k, the verifier reports `bad_checkpoint` at the first
  signed checkpoint at or after k. Naive edits, deletions, insertions and reorderings are reported
  at the exact seq.
- Triggers stop the app role and mistakes, not a database owner: owner-level changes are detected,
  not prevented.
- An evidence pack proves integrity only against a key you trust: pin it with `--expect-key`.
- Pattern-based redaction misses free-text personal data such as names or addresses.
- A posting commits before its result event is recorded. If ingest fails between the two, the
  posting exists without its result event (the approval prerequisite is still enforced, and the
  scorecard's trace coverage would show the gap).
- The extractor is a deterministic mock with deliberate errors; its cost is an *estimate* from token
  counts at a stated price table, not real spend. Accuracy of a real model was not measured.
- Invoice checks catch arithmetic, policy and duplicate problems; they cannot tell that a
  well-formed invoice from an allowlisted vendor is fraudulent. That is what human review is for.

## Run it
Requirements: Node 22, npm. No API keys, no external services (PGlite runs Postgres in-process).
```bash
npm ci
npm run keys      # generates .env.local (Ed25519 signing key + demo HMAC secret), gitignored
npm run seed      # optional: replays the synthetic Northbeam inbox and approves/posts a sample
npm run dev       # http://localhost:3103
```
| Command | What it does |
|---|---|
| `npm run lint` / `npm run typecheck` | ESLint (incl. eslint-plugin-security) / `tsc --noEmit` (app + SDK) |
| `npm test` | Vitest: JCS vectors, chain, triggers, tamper suite, ingest auth/schema/idempotency/redaction, SDK, demo, evidence pack |
| `npm run e2e` | Playwright + axe (through the shared heavy-job lock) |
| `node scripts/tamper-suite.mjs 1000` | Randomised tamper suite, writes `proof/tamper.json` |
| `npm run proof` | Builds, starts on :3103, runs everything below, writes `proof/proof.json` |

Verify a pack yourself: download one from `/export`, then in any folder:
```bash
node verify.mjs tracebook-northbeam-demo-….zip --expect-key <key id shown on /export>
```

## Proof
All numbers below come from `proof/proof.json`, generated by `npm run proof` on the build laptop
(i5, 16 GB, no GPU, Windows 11, Node 22). Lighthouse is a local production build with simulated
mobile throttling, not field data.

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

## Repository map
```
packages/sdk/            TypeScript SDK (fetch + Web Crypto only)
src/lib/canonical.ts     RFC 8785 JCS
src/lib/chain/           chain core, DB writer/reader, tamper suite
src/lib/ingest/          HMAC auth, zod schema, redaction, rate limit, handler
src/lib/export/          evidence pack builder, MAPPING.md, standalone verify.mjs
src/lib/invoice, llm/    Northbeam invoice intake: checks, approvals, AP posting, scorecard; mock extractor
fixtures/invoices/       ~200 synthetic invoice emails + labelled scenarios (scripts/gen-invoices.mjs)
drizzle/                 migrations incl. append-only triggers
scripts/                 keys, seed, tamper suite, ingest bench, proof
```

See `RUNBOOK.md` (deploy, rollback, key rotation, alerts, known limits) and `CASE_STUDY.md`.
For hosting setup, see [Deploy (Netlify + Neon)](RUNBOOK.md#deploy-netlify--neon).
