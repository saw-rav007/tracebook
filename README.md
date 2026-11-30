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
_Run `npm run proof` to populate this section._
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
