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
    system_id: 'fairway-prescreen',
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
