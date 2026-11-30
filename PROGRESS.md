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
