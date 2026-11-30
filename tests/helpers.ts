import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { loadSigningKey, type SigningKey } from '@/lib/chain/core';
import { registerSigningKey, type PreparedEvent, type TxDb } from '@/lib/chain/store';
import { createMemoryDb } from '@/lib/db/client';
import { migrateDb } from '@/lib/db/migrate';

export const TEST_TENANT = 'test-tenant';

export function ephemeralKey(): SigningKey {
  return loadSigningKey(
    generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  );
}

export async function freshDb(tenantId = TEST_TENANT) {
  const { db, pg } = createMemoryDb();
  await migrateDb(db, 'pglite');
  const key = ephemeralKey();
  await registerSigningKey(db, key);
  await db.execute(sql`
    INSERT INTO tenants (id, name, api_key_id, hmac_secret_ref, hash_salt)
    VALUES (${tenantId}, 'Test tenant', ${'key_' + tenantId}, 'env:TEST_SECRET', 'salt')`);
  return { db: db as unknown as TxDb, pg, key };
}

let counter = 0;
export function prepared(overrides: Partial<PreparedEvent> = {}): PreparedEvent {
  counter++;
  return {
    decision_id: `dec-${Math.floor(counter / 5)}`,
    kind: 'input',
    system_id: 'northbeam-ap-intake',
    system_version: '1.0.0',
    actor: 'system',
    model: null,
    payload: { n: counter, nested: { a: [1, 2.5, 'x'], b: null } },
    payload_sha256: randomBytes(32).toString('hex'),
    occurred_at: new Date(Date.UTC(2026, 10, 30, 9, 0, 0, counter % 1000)).toISOString(),
    idempotency_key: `idem-${counter}-${randomBytes(4).toString('hex')}`,
    ...overrides,
  };
}

export function ingestEvent(overrides: Partial<Omit<PreparedEvent, 'payload_sha256'>> = {}) {
  const {
    decision_id, kind, system_id, system_version, actor, model, payload, occurred_at, idempotency_key,
  } = prepared(overrides);
  return { decision_id, kind, system_id, system_version, actor, model, payload, occurred_at, idempotency_key };
}

export async function freshIngest(options: {
  limiter?: import('@/lib/ingest/rate-limit').RateLimiter;
  redactionRules?: unknown;
} = {}) {
  const { createIngestHandler } = await import('@/lib/ingest/handler');
  const { signRequest } = await import('@/lib/ingest/auth');
  const { ensureTenant } = await import('@/lib/tenants');
  const { vi } = await import('vitest');
  const { db, pg, key } = await freshDb();
  const secret = 'synthetic-ingest-fixture';
  const keyId = 'key_ingest_fixture';
  const tenantId = 'ingest-fixture';
  const salt = 'ingest-test-salt';
  vi.stubEnv('INGEST_FIXTURE_SECRET', secret);
  await ensureTenant(db, {
    id: tenantId,
    name: 'Synthetic ingest fixture',
    api_key_id: keyId,
    hmac_secret_ref: 'env:INGEST_FIXTURE_SECRET',
    redaction_rules: options.redactionRules ?? [],
    hash_salt: salt,
  });
  const initialNow = Date.UTC(2026, 10, 30, 9);
  let nowMs = initialNow;
  const timestamp = String(initialNow / 1000);
  const handler = createIngestHandler({
    db, signingKey: key, now: () => nowMs, limiter: options.limiter,
  });
  function request(rawBody: string, headers?: HeadersInit) {
    const allHeaders = new Headers({
      'Content-Type': 'application/json',
      'X-TB-Key': keyId,
      'X-TB-Timestamp': timestamp,
      'X-TB-Signature': signRequest(secret, timestamp, rawBody),
    });
    new Headers(headers).forEach((value, name) => allHeaders.set(name, value));
    return new Request('http://localhost/api/v1/events', { method: 'POST', headers: allHeaders, body: rawBody });
  }
  return {
    db, pg, key, keyId, tenantId, salt, secret, initialNow, timestamp, handler, request,
    send: (body: unknown) => handler(request(JSON.stringify(body))),
    setNow: (time: number) => { nowMs = time; },
    close: async () => {
      vi.unstubAllEnvs();
      await pg.close();
    },
  };
}
