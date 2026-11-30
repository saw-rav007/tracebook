# TraceBook runbook (concept build)

Operational notes for running TraceBook beyond a laptop. Nothing here has been deployed by the
studio yet: the Vercel + Neon path is written from the code and the providers' documented
behaviour, and is **not verified against a live deployment**.

## Moving parts
| Part | Where | Notes |
|---|---|---|
| Next.js app (pages + `/api/v1/events`, `/api/v1/checkpoints`, `/api/export`) | Vercel (Node runtime) | All routes are dynamic; no edge runtime for DB routes. |
| Postgres | Neon (prod) / PGlite in `.data/pglite` (local) | `DATABASE_URL` switches to Neon via `drizzle-orm/neon-serverless` (WebSocket pool: the chain append needs an interactive transaction). |
| Signing key (Ed25519) | env `TRACEBOOK_SIGNING_KEY` (PKCS#8 DER, base64) | Signs checkpoints and evidence-pack manifests. Public half is stored in `signing_keys`. |
| Tenant HMAC secrets | env, referenced by `tenants.hmac_secret_ref` (`env:NAME`) | Demo tenant: `DEMO_TENANT_HMAC_SECRET`. |

## Deploy (Vercel + Neon)
1. Create a Neon project and database. Create two roles:
   - `tracebook_owner`: owns the schema, used **only** for migrations.
   - `tracebook_app`: used by the app. Grant least privilege:
     ```sql
     GRANT USAGE ON SCHEMA public TO tracebook_app;
     GRANT SELECT, INSERT ON events, checkpoints, signing_keys TO tracebook_app;
     GRANT SELECT ON tenants TO tracebook_app;
     -- no UPDATE, DELETE, TRUNCATE; the app role cannot disable triggers (not the owner)
     ```
2. Run migrations with the owner role: `DATABASE_URL=<owner url> npx drizzle-kit migrate`
   (applies `drizzle/0000_init.sql` and the append-only triggers in `drizzle/0001_append_only.sql`).
3. Generate secrets on a trusted machine: `npm run keys` writes `.env.local`. Copy the values into
   Vercel project env (Production + Preview separately; use different keys per environment):
   `TRACEBOOK_SIGNING_KEY`, `TRACEBOOK_SIGNING_KEY_ID`, `DEMO_TENANT_HMAC_SECRET`,
   `DATABASE_URL` (app role), `DEMO_MODE=1` for a public demo (`0` otherwise).
4. Publish the signing key id (`TRACEBOOK_SIGNING_KEY_ID`) somewhere independent of the app
   (README of the receiving party, a signed email, a ticket). Auditors pin it with
   `node verify.mjs pack.zip --expect-key <id>`. A key id read from the pack itself proves nothing.
5. Deploy: push to the Git provider connected to Vercel (the user does this; agents never push).
6. Smoke test: `GET /api/v1/checkpoints` returns the key; `/integrity?verify=1` shows "chain intact".

Note: `src/lib/export/verify.mjs` and `drizzle/**` are read from disk at runtime. If a deploy shows
"ENOENT verify.mjs", add them to `outputFileTracingIncludes` in `next.config.ts`.

## Rollback
- App: promote the previous deployment in Vercel. Schema changes are additive only; there is no
  down-migration for the log tables by design.
- Data: there is no "undo" for events. A wrong event is corrected by a new event (for example a
  `human_review` with `corrects_seq`). Restoring a Neon branch to an earlier point **truncates the
  chain**: every evidence pack or published checkpoint issued after that point will then show
  `truncated`. That is the system working; record the incident and the reason.

## Rotate keys
- **Signing key** (planned, yearly, or on suspected exposure):
  1. `npm run keys -- --rotate` on a trusted machine; set the new `TRACEBOOK_SIGNING_KEY(_ID)` in env.
  2. Deploy. On first use the new public key is inserted into `signing_keys`; old keys stay so old
     checkpoints keep verifying (`signing_keys` rows cannot be deleted by trigger).
  3. Retire the old key: `UPDATE signing_keys SET retired_at = now() WHERE key_id = '<old>'`
     (the only update the trigger allows). Publish the new key id to auditors.
  4. On exposure: also export a pack immediately after rotation and record the time window during
     which the old key could have been misused; checkpoints signed by the old key after that time
     should be treated as untrusted.
- **Tenant HMAC secret**: set a new env value, update the client (SDK `secret`), deploy. Requests
  signed with the old secret fail with 401 `unauthorized`. For zero-downtime rotation you would add
  a second accepted secret; this concept build supports one secret per tenant.

## What alerts mean (and what to do)
TraceBook has no paging integration in this concept build. These are the conditions to alert on
once one exists (Sentry / uptime check per the studio's ops defaults):
| Signal | Meaning | Action |
|---|---|---|
| `/integrity?verify=1` (or a scheduled `verifyStoredChain`) returns `ok: false` | The stored log no longer matches its chain or checkpoints: someone with owner/superuser rights changed rows, or storage was restored to an earlier point. | Freeze writes, take a DB snapshot, export a pack, compare against the last pack given to auditors. Treat as a security incident. |
| Spike in 401 `unauthorized` | Wrong/rotated secret on a client, or someone probing. | Check the client's config; check source IPs. |
| 401 `stale_timestamp` | Client clock drift > 5 min, or replay attempts. | Fix NTP on the client. Replays are refused by design. |
| 429 from ingest | A client exceeds its rate (`INGEST_RATE_PER_SEC`, `INGEST_BURST`). | The SDK retries with backoff; raise limits if legitimate. |
| 5xx from ingest | DB unavailable or a migration missing. | SDK queues and retries; check Neon status and logs. |
| Last checkpoint older than ~1 h while events keep arriving | Checkpointing is failing (key missing or invalid). | Check `TRACEBOOK_SIGNING_KEY`; events after the last checkpoint are only chain-protected until fixed. |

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
