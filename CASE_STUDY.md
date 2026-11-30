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
_Numbers are filled from `proof/proof.json` after `npm run proof`._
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
