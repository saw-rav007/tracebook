# Case study: TraceBook (concept build)

**Shipwright Labs concept build.** No client commissioned this. "Fairway Lending" is fictional and
every record is synthetic. Not legal advice.

## Problem
Companies adding AI to decisions people care about (here: pre-screening loan enquiries, an
Annex III "high-risk" area under the EU AI Act) are asked to show what the system did: the input,
the documents it retrieved, the model and parameters, the output, the disclosure shown to the
person, and whether a human overrode it. The Act expects automatic logging (Art. 12), deployer log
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

## Proof
<!-- PROOF:START -->
_Numbers are filled from `proof/proof.json` after `npm run proof`._
<!-- PROOF:END -->

## What this does not prove (honest limits)
- It is not a compliance product. The Art. 12/26/50 table maps evidence to articles; whether those
  articles apply and are satisfied is a legal question.
- Triggers stop mistakes and least-privileged roles, not a database owner. Owner-level changes are
  *detected* (chain + checkpoints), not prevented. Events after the latest checkpoint are protected
  by the chain only until the next checkpoint (every 500 events, hourly, and on every export).
- An evidence pack proves integrity only against a signing key you trust: pin the key id obtained
  out of band (`--expect-key`).
- Pattern-based redaction misses free-text personal data such as names and addresses.
- Measured on one laptop with PGlite (Postgres compiled to WebAssembly, in-process). Neon
  production performance and the Vercel deployment were not measured or verified.
