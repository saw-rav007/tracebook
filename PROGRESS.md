# TraceBook progress

## 2026-11-30 (paused by coordinator for budget)
- **Done:** slices 1 (scaffold), 2 (JCS, RFC 8785 vectors), 3 (schema, append-only triggers, chain
  writer, checkpoints, `npm run keys`), 4 (tamper suite: 1000/1000 detected, first bad seq and kind
  correct, 0 false alarms; known-limit window reported separately), 9-core (evidence pack builder +
  standalone `verify.mjs`, 1-byte flips all fail, offline run test). All committed and tested.
  Slice 5 (ingest, by Codex) and 6 (SDK, by Codex) are committed in the WIP commit after this
  file: Codex reported 169/169 + 20/20 tests passing before my auth fixes.
- **Unverified:** my lead fixes to ingest auth after Codex finished (signature checked before the
  timestamp window, per-key rate limit after auth + pre-auth limiter per client address,
  dummy HMAC for unknown keys, app init not caching a failed promise) and the new regression test
  in `tests/ingest-rate-limit.test.ts`. Run first on resume:
  `npx vitest run tests/ingest-auth.test.ts tests/ingest-rate-limit.test.ts packages/sdk`.
- **Next:** slice 7 (Fairway demo; prompt ready), 8 (viewer + /api/export + /integrity limits box;
  prompt ready), 10 (bench, proof.mjs, e2e; prompt ready). Prompts are in the session scratchpad;
  if lost, regenerate from ARCHITECTURE.md slices. Then `scripts/render-proof.mjs`, honesty pass on
  README/RUNBOOK/CASE_STUDY (drafts written, numbers pending), HANDOFF update, final commit.
- **Blockers:** Claude/Codex usage windows (coordinator schedules resume). Nothing else.

## 2026-11-30 spec change (coordinator, user-approved)
- Demo is now the **Northbeam Supplies AP invoice-intake agent** (replaces Fairway). SPEC.md item 6,
  /demo, /review, /scorecard, A9–A12 and new proof metrics; ARCHITECTURE.md Demo section, slice 7.
- Old Fairway slice-7 prompt discarded. On resume: read the new Demo section, write a fresh slice-7
  prompt for Codex (fixtures generator, mock extractor, UI, SDK wiring); lead writes the checks,
  `postInvoice` path and scorecard metric logic. Slice 8/10 prompts must be re-checked against the
  new screens and metrics (they still mention Fairway, /decisions filters by outcome, etc.).
- Still paused until the coordinator resumes this session.

## 2026-11-30 resumed (Opus slot)
- Verified: ingest auth + rate-limit + SDK tests 39/39 (lead auth fixes now verified).
- Done [lead]: `src/lib/invoice/{types,checks,posting,scorecard}.ts`, migration `0002_invoice_ap.sql`,
  `tests/invoice-lead.test.ts` (26 tests: every check, approvals, postInvoice refusals incl. crafted
  rows, DB guards, balance trigger, concurrency, scorecard math). Tenant renamed `northbeam-demo`.
  Decision log updated. Commit 92164dc.
- In progress: slice 7 [codex] (fixtures generator, mock extractor, pipeline, /demo, /review,
  /scorecard, scripts/scorecard.mjs). Prompt in session scratchpad `slice7.txt`.
- Next: review slice 7, rewrite slice 8/10 prompts for Northbeam (routes from slice 7), run them,
  full DoD gate.

## 2026-12-01 done (Definition of Done)
- Slices 7, 8, 10 built by Codex and reviewed; lead fixes from review and the gate: redaction never
  touches identifiers (UUID tails matched the IBAN rule), scorecard requires request+result per
  attempt and compares full approved values, PGlite kept out of the Next bundle (500s in prod),
  invoice queries filter by system in SQL, first hourly checkpoint without a prior one, seed leaves
  18 emails for the demo button, bench honours 429 Retry-After.
- Gate: `npm ci`, lint, typecheck, 208 unit tests, 16/16 e2e, `npm run proof` green at 1a45508;
  `node ../_tools/validate-proof.mjs` valid. Proof tables rendered into README and CASE_STUDY.
- Not verified: Neon/Vercel production path (no live DB, user deploys later); real-model accuracy
  (mock extractor only). One earlier proof run had the ingest bench exit 1 with the message lost;
  the standalone rerun and the final proof passed with 0 rate-limit retries (cause unknown).
- HANDOFF.md lives outside demos/tracebook, so this file is the TraceBook hand-over.

## 2026-12-01 launch prep

- Added Netlify deployment configuration, a nightly background reset for the synthetic demo, and
  a manual Neon seed option. Updated the deployment runbook and architecture decision log.
- Added a homepage walkthrough with links to invoice intake, the decision trail, and the tamper
  test. Added local reset and token tests and a Playwright walkthrough test.
- The five reset and token tests, lint, and typecheck passed.
- **UNTESTED on real Netlify/Neon.** Playwright and proof runs were outside this launch-prep check.
- Deploy: `deploy/provision.json` (Neon roles, env, seed + `npm run db:grant` as owner). Signing key = Ed25519 PKCS#8 DER base64 (no PEM).
- Remote seed/reset: build the demo in memory, bulk-load per table in one transaction (`src/lib/demo/transfer.ts`); `seed --remote` now wipes + reloads, safe to re-run. Untested on real Neon.
