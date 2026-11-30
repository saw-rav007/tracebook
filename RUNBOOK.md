# TraceBook runbook (concept build)

TraceBook uses Netlify for the Next.js app and its scheduled reset, and Neon for Postgres.
The studio has not deployed this setup. **UNTESTED on real Netlify/Neon** applies throughout the
deployment and operations instructions below.

## Moving parts

| Part | Where | Notes |
|---|---|---|
| Next.js pages and APIs | Netlify Node functions | Netlify's Next.js runtime handles routing. Database routes use the Node runtime. |
| Demo reset | Netlify scheduled and background functions | The scheduled function authenticates its request with a shared reset token. The background function rebuilds and reseeds the demo. |
| Postgres | Neon (hosted), PGlite in `.data/pglite` (local) | `DATABASE_URL` selects Neon's WebSocket pool, which supports the interactive transactions used for chain appends. |
| Ed25519 signing key | Netlify environment variables | Signs checkpoints and evidence-pack manifests. The public half is stored in `signing_keys`. |
| Tenant HMAC secrets | Netlify environment variables | The `tenants.hmac_secret_ref` field names an environment variable. The demo reads `DEMO_TENANT_HMAC_SECRET`. |

## Deploy (Netlify + Neon)

1. **UNTESTED on real Netlify/Neon.** Create a dedicated Neon database for TraceBook. For a public
   synthetic demo, one owner role can serve the app and run the reset. Use a dedicated database
   containing only TraceBook's synthetic data. For production, use two roles, keep
   `DEMO_MODE` at `0`, and leave the reset token and reset URL unset.
2. **UNTESTED on real Netlify/Neon.** In a two-role setup, use `tracebook_owner` for migrations and
   create `tracebook_app` as a restricted login role in SQL without membership in the owner
   role. Set `DATABASE_URL` to the restricted role in Netlify. Before deploying or upgrading the app,
   run `npx drizzle-kit migrate` with the owner connection in your local environment.
   Then grant the app role access as the owner. Set `TRACEBOOK_APP_ROLE` to the exact role name so
   the runtime leaves migrations to the owner.
   ```sql
   GRANT USAGE ON SCHEMA public TO tracebook_app;
   GRANT SELECT, INSERT ON tenants, events, checkpoints, signing_keys,
     ap_approvals, ap_postings, ap_entries TO tracebook_app;
   GRANT UPDATE (used_at) ON ap_approvals TO tracebook_app;
   ```
   The approval trigger limits the update to consuming an unused approval once. Keep table
   ownership, DELETE, and TRUNCATE with the owner.
3. **UNTESTED on real Netlify/Neon.** Run `npm run keys` on a trusted machine. It writes key material
   to the gitignored `.env.local` file. Set the variables for the Netlify production deploy context
   using the list below. Give any deploy previews a separate database and keys.
4. **UNTESTED on real Netlify/Neon.** Connect the project to a Netlify site with this folder as the
   base directory. Netlify reads `netlify.toml`, builds with Node 22 via `npm run build`, and
   auto-installs `@netlify/plugin-nextjs`. Next.js remains the source for response security headers.
5. **UNTESTED on real Netlify/Neon.** For the initial synthetic data, seed the fresh demo database
   with the manual command under [Nightly demo reset](#nightly-demo-reset). Once the deploy is
   published, check that `GET /api/v1/checkpoints` returns the expected signing key and that
   `/integrity?verify=1` reports an intact chain. Open the invoice demo and download an evidence pack
   to check that the inbox files and standalone verifier are present in the deployed functions.
6. **UNTESTED on real Netlify/Neon.** Publish `TRACEBOOK_SIGNING_KEY_ID` through an independent
   channel. Auditors can pin it with `node verify.mjs pack.zip --expect-key <id>`.

### Environment variables

**UNTESTED on real Netlify/Neon.** Set these in **Netlify site settings > Environment variables**.
Scope runtime variables to Functions and to the relevant deploy context. Set `DATABASE_URL` in
the local shell environment for manual migrations. The seed CLI can also read `.env.local`.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Neon's pooled or direct connection string. Use the owner for a single-role demo and the restricted role for a two-role app. Use the owner URL for manual migrations. |
| `DEMO_MODE` | Use `1` to enable reset on the synthetic demo and `0` for production. The reset requires the literal value `1`. |
| `TRACEBOOK_SIGNING_KEY` | Ed25519 private key (PKCS#8 DER, base64) from `npm run keys`. |
| `TRACEBOOK_SIGNING_KEY_ID` | Public key fingerprint from `npm run keys`. |
| `DEMO_TENANT_HMAC_SECRET` | Demo tenant's ingest secret from `npm run keys`. |
| `DEMO_RESET_TOKEN` | Separate random shared token used by the scheduled function and checked by the background function. Required for nightly reset. |
| `DEMO_RESET_DATABASE_URL` | Optional owner-role connection string for a two-role demo reset. The background function falls back to `DATABASE_URL` when this is unset. |
| `TRACEBOOK_APP_ROLE` | Optional restricted Postgres role name. The reset restores this role's grants and the app skips automatic migrations when connected as this role. Omit for a single-role demo. |
| `DEMO_TENANT_HASH_SALT` | Optional salt used for demo input fingerprints. |
| `LLM_PROVIDER` | Use `mock` for the synthetic demo. |

### Nightly demo reset

- **UNTESTED on real Netlify/Neon.** On a published demo deploy, the `reset-demo` scheduled function
  runs at 03:00 UTC. It sends a POST with `x-reset-token` to `/.netlify/functions/reset-demo-background`
  using Netlify's `URL` environment variable. A successful dispatch acknowledges the request.
  Check the background function's log for the seed summary to confirm completion.
- **UNTESTED on real Netlify/Neon.** The background function checks the token and `DEMO_MODE=1`.
  The reset refuses any database with a tenant other than the demo tenant. It drops and recreates
  the public schema, drops the Drizzle migration history, reapplies migrations, restores any
  configured app-role grants, and reseeds from genesis with a fresh signed checkpoint. All
  existing demo activity is discarded. Demo pages can be briefly empty or unavailable during
  the rebuild. Allow a reset to finish before dispatching another.
- **UNTESTED on real Netlify/Neon.** To manually seed a fresh Neon demo database, configure the
  demo keys, the owner-role `DATABASE_URL`, and `DEMO_MODE=1` in your shell or `.env.local`.
  Run `npm run seed -- --remote`. The command seeds the target database directly. Use
  `npm run seed` for local PGlite.

### Free-tier notes

**UNTESTED on real Netlify/Neon.** Expect Netlify function cold starts and usage quotas. Budget
roughly 10–26 seconds for synchronous Node functions, 30 seconds for the scheduled dispatcher,
and up to 15 minutes for the background reset. Check the current timeouts and quotas for your
plan. Neon free-tier compute auto-suspends when idle, which can add startup latency. Netlify's
Node runtime supports the Neon WebSocket driver, and the database routes run in Node functions.
The seed makes many database round trips and may run slowly over the network. Its live runtime
has not been measured.

## Rollback

- **UNTESTED on real Netlify/Neon.** In Netlify's Deploys view, select a previous successful deploy
  and publish it. Schema changes are additive. Republishing an app deploy does not roll back
  Neon migrations.
- **UNTESTED on real Netlify/Neon.** Correct a wrong event by appending a new event such as a
  `human_review` with `corrects_seq`. Restoring a Neon branch to an earlier point truncates its
  chain. Evidence packs and published checkpoints issued after that point may show the
  truncation. Record the incident and its cause.

## Rotate keys

- **UNTESTED on real Netlify/Neon.** For a planned signing-key rotation or suspected exposure,
  run `npm run keys -- --rotate` on a trusted machine. Update `TRACEBOOK_SIGNING_KEY` and
  `TRACEBOOK_SIGNING_KEY_ID` in Netlify and deploy. The app inserts the new public key on first
  use. Previous keys continue to verify previous checkpoints.
- **UNTESTED on real Netlify/Neon.** Retire the old signing key as the owner with
  `UPDATE signing_keys SET retired_at = now() WHERE key_id = '<old>'`. Publish the new key id to
  auditors. After a suspected exposure, export a fresh pack and record when the old key could
  have been misused.
- **UNTESTED on real Netlify/Neon.** For HMAC rotation, update the affected tenant's secret in
  Netlify and deploy. Update the client SDK's `secret`. A request signed with the old secret
  returns `401 unauthorized` after the new deployment starts serving traffic.
- **UNTESTED on real Netlify/Neon.** For reset token rotation, replace `DEMO_RESET_TOKEN` for the
  production Functions scope and deploy so the scheduled and background functions share the
  new value.

## What alerts mean (and what to do)

TraceBook has no paging integration. **UNTESTED on real Netlify/Neon.** Use Netlify function logs
and Neon metrics to investigate these conditions when monitoring is in place.

| Signal | Meaning | Action |
|---|---|---|
| Unexpected verification failure at `/integrity?verify=1` | The stored history no longer matches its chain or signed checkpoints. | Freeze writes, take a Neon snapshot, and compare with the most recent evidence pack held by an auditor. |
| Spike in `401 unauthorized` | Secret mismatch or probing. | Check Netlify and client configuration and inspect Netlify request logs. |
| `401 stale_timestamp` | The client's clock drifted by more than five minutes or a request was replayed. | Check the client's clock sync. |
| `429` from ingest | An ingest rate limit was exceeded. | Check request volume before adjusting `INGEST_RATE_PER_SEC` or `INGEST_BURST`. The SDK retries with backoff. |
| `5xx` from ingest | The DB may be unavailable or a migration may be missing. | Check Netlify function logs, Neon status, and migration history. |
| The most recent checkpoint is older than an hour while events keep arriving | Checkpointing may be failing. | Check the signing config and Netlify function logs. Recent events have chain protection until a new signed checkpoint is available. |
| No nightly seed summary or the background function reports a failure | Dispatch or reseeding failed. | Check both Netlify function logs, the reset configuration, and Neon availability. Verify the chain after the next successful run. |

## Retention (EU AI Act Art. 26(6) context; not legal advice)
- The app has no delete path; retention is "forever" unless you add archival. Deployers of
  high-risk systems must keep logs for at least six months (longer where other law requires).
- Production upgrade path: periodically export evidence packs and store them in WORM object storage
  (for example S3 Object Lock in compliance mode), and/or stream checkpoints to an external
  witness. This is documented, **not built**, here.

## Known limits (honest list)
- The DB triggers stop the app role and mistakes, not a table owner or superuser, who can disable
  triggers. The hash chain + signed checkpoints make such changes **detectable**, not impossible.
- Events newer than the latest checkpoint are protected by the chain only. An attacker with owner
  rights can rewrite that tail undetectably if no signed head covering it exists outside the
  database yet; an export taken afterwards would sign the forged head. Tampering after the last
  checkpoint is caught only by a previously exported or externally held signed head.
  **Production mitigation:** frequent checkpoints (every 500 events, at least hourly, on every
  export) **and** publishing/anchoring each checkpoint outside the database as it is signed, e.g.
  writing `GET /api/v1/checkpoints` output to object storage with object lock (S3 Object Lock in
  compliance mode) or sending it to the auditor. Not built in this concept build.
- Payloads are redacted with pattern rules (email, phone, IBAN-like + tenant rules). Patterns miss
  things (names, addresses in free text). Don't send what you must not store.
- One signing key per deployment, one HMAC secret per tenant, in-memory rate limiting (per instance).
