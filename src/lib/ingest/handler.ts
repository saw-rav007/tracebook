import { createHash } from 'node:crypto';
import { canonicalBytes } from '@/lib/canonical';
import type { SigningKey } from '@/lib/chain/core';
import { appendEvents, type PreparedEvent, type TxDb } from '@/lib/chain/store';
import { findTenantByKeyId, resolveSecret } from '@/lib/tenants';
import { burnVerification, verifyRequestSignature } from './auth';
import { createRateLimiter, type RateLimiter } from './rate-limit';
import { defaultRules, getTenantRules, redactPayload } from './redact';
import { formatIssues, ingestBodySchema, normalizeBody } from './schema';

const noStore = { 'Cache-Control': 'no-store' };

function errorResponse(status: number, error: string, message: string, headers?: Record<string, string>) {
  return Response.json({ error, message }, { status, headers: { ...noStore, ...headers } });
}

function authFailure(reason: string) {
  console.warn('Ingest authentication failed', { reason });
  return reason === 'stale_timestamp'
    ? errorResponse(401, 'stale_timestamp', 'Request timestamp is outside the allowed window')
    : errorResponse(401, 'unauthorized', 'Request authentication failed');
}

/** Best-effort client address for the pre-auth limiter (first X-Forwarded-For hop on Vercel). */
function clientAddress(req: Request): string {
  const fwd = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return fwd || req.headers.get('x-real-ip') || 'local';
}

async function readBody(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get('content-length')) > maxBytes) return null;
  if (!req.body) return '';

  const reader = req.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export function createIngestHandler({
  db,
  signingKey,
  now = Date.now,
  limiter = createRateLimiter(),
  preAuthLimiter = createRateLimiter({ ratePerSec: 1000, burst: 2000 }),
  maxBodyBytes = 1_048_576,
}: {
  db: TxDb;
  signingKey: SigningKey;
  now?: () => number;
  /** Per authenticated key. Applied after the signature check, so a stranger can't drain a tenant's bucket. */
  limiter?: RateLimiter;
  /** Per client address, before any DB or crypto work: bounds unauthenticated load. */
  preAuthLimiter?: RateLimiter;
  maxBodyBytes?: number;
}): (req: Request) => Promise<Response> {
  return async (req) => {
    const mediaType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return errorResponse(415, 'unsupported_media_type', 'Content-Type must be application/json');
    }

    let rawBody: string | null;
    try {
      rawBody = await readBody(req, maxBodyBytes);
    } catch {
      return errorResponse(400, 'invalid_body', 'Could not read the request body');
    }
    if (rawBody === null) return errorResponse(413, 'body_too_large', 'Request body is too large');

    const keyId = req.headers.get('x-tb-key');
    const timestamp = req.headers.get('x-tb-timestamp');
    const signature = req.headers.get('x-tb-signature');
    if (!keyId || !timestamp || !signature) {
      return errorResponse(401, 'missing_auth', 'Required authentication headers are missing');
    }

    try {
      const nowMs = now();
      const tooMany = (retryAfterSec: number) =>
        errorResponse(429, 'rate_limited', 'Too many requests', { 'Retry-After': String(retryAfterSec) });
      const pre = preAuthLimiter.take(clientAddress(req), nowMs);
      if (!pre.ok) return tooMany(pre.retryAfterSec);

      const tenant = await findTenantByKeyId(db, keyId);
      if (!tenant) {
        burnVerification(timestamp, signature, rawBody);
        return authFailure('unknown_key');
      }
      const auth = verifyRequestSignature({
        secret: resolveSecret(tenant.hmac_secret_ref), timestamp, signature, rawBody, nowMs,
      });
      if (!auth.ok) return authFailure(auth.code);

      const limit = limiter.take(keyId, nowMs);
      if (!limit.ok) return tooMany(limit.retryAfterSec);

      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return errorResponse(400, 'invalid_json', 'Request body is not valid JSON');
      }
      const parsed = ingestBodySchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({
          error: 'schema_violation', message: 'Request body failed validation', issues: formatIssues(parsed.error),
        }, { status: 400, headers: noStore });
      }

      const rules = [...defaultRules, ...getTenantRules(tenant.id, tenant.redaction_rules)];
      let redactions = 0;
      const prepared = normalizeBody(parsed.data).map((event): PreparedEvent => {
        const { value, counts } = redactPayload(event.payload, rules);
        for (const count of Object.values(counts)) redactions += count;
        const payload_sha256 = createHash('sha256')
          .update(tenant.hash_salt, 'utf8')
          .update('\u0000', 'utf8')
          .update(canonicalBytes(event.payload))
          .digest('hex');
        return { ...event, payload: value, payload_sha256 };
      });

      const { results } = await appendEvents(db, tenant.id, prepared, { key: signingKey });
      const duplicates = results.filter((result) => result.duplicate).length;
      return Response.json({
        accepted: results.length - duplicates,
        duplicates,
        results: results.map((result, index) => ({ idempotency_key: prepared[index].idempotency_key, ...result })),
        redactions,
      }, { headers: noStore });
    } catch {
      console.error('Ingest request failed');
      return errorResponse(500, 'internal_error', 'Could not ingest events');
    }
  };
}
