import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getApp, resetAppCache } from '@/lib/app';
import { verifyStoredChain } from '@/lib/chain/store';
import { createMemoryDb, withDbHandle } from '@/lib/db/client';
import { migrateDb } from '@/lib/db/migrate';
import { resetDemo } from '@/lib/demo/reset';
import { matchesResetToken } from '@/lib/demo/reset-token';
import { seedDemo } from '@/lib/demo/seed';
import { readIntakeDecisions, readyInvoices } from '@/lib/invoice/queries';
import { DEMO_TENANT } from '@/lib/tenants';

beforeEach(() => {
  vi.stubEnv('DEMO_MODE', '1');
  vi.stubEnv('TRACEBOOK_APP_ROLE', undefined);
  vi.stubEnv('TRACEBOOK_SIGNING_KEY', undefined);
  vi.stubEnv('DEMO_TENANT_HMAC_SECRET', randomBytes(32).toString('hex'));
});

afterEach(() => {
  resetAppCache();
  vi.unstubAllEnvs();
});

async function withMemoryDb(work: (db: ReturnType<typeof createMemoryDb>['db']) => Promise<void>) {
  const { db, pg } = createMemoryDb();
  try {
    await withDbHandle({ driver: 'pglite', db }, () => work(db));
  } finally {
    await pg.close();
  }
}

it('reseeds the demo from genesis on consecutive resets', async () => {
  await withMemoryDb(async (db) => {
    const summary = await seedDemo();
    const count = readyInvoices(await readIntakeDecisions(db)).length;
    expect(count).toBeGreaterThan(0);
    const initial = await verifyStoredChain(db, DEMO_TENANT.id);
    if (!initial.ok) throw new Error(initial.detail);
    expect(initial.checkpointsChecked).toBeGreaterThan(0);

    for (let reset = 0; reset < 2; reset++) {
      const previousApp = await getApp();
      expect(await resetDemo()).toBe(summary);
      expect(await getApp()).not.toBe(previousApp);
      expect(readyInvoices(await readIntakeDecisions(db))).toHaveLength(count);
      const verified = await verifyStoredChain(db, DEMO_TENANT.id);
      if (!verified.ok) throw new Error(verified.detail);
      expect(verified.headSeq).toBe(initial.headSeq);
      expect(verified.checkpointsChecked).toBeGreaterThan(0);
    }
  });
}, 180_000);

it.each(['0', undefined])('refuses to reset with DEMO_MODE=%s', async (mode) => {
  vi.stubEnv('DEMO_MODE', mode);
  await expect(resetDemo()).rejects.toThrow('Demo reset requires DEMO_MODE=1');
});

it('refuses to reset a database with a foreign tenant and preserves the row', async () => {
  await withMemoryDb(async (db) => {
    await migrateDb(db, 'pglite');
    const tenant = await db.execute(sql`
      INSERT INTO tenants (id, name, api_key_id, hmac_secret_ref, hash_salt)
      VALUES ('foreign', 'Foreign tenant', 'foreign', 'env:TEST_SECRET', 'foreign-salt')
      RETURNING id
    `);
    await expect(resetDemo()).rejects.toThrow('database contains a foreign tenant');
    expect((await db.execute(sql`SELECT id FROM tenants`)).rows).toEqual(tenant.rows);
  });
});

it('accepts only a matching configured reset token', () => {
  const token = randomBytes(16).toString('hex');
  expect(matchesResetToken(token, token)).toBe(true);
  expect(matchesResetToken(token + 'x', token)).toBe(false);
  expect(matchesResetToken(token.replace(/^./, (char) => char === '0' ? '1' : '0'), token)).toBe(false);
  expect(matchesResetToken(null, token)).toBe(false);
  expect(matchesResetToken(token, undefined)).toBe(false);
  expect(matchesResetToken('', '')).toBe(false);
});

it('bulk-loads a locally built demo into an empty database byte for byte, chain still verifying', async () => {
  // As in deployment, one configured key signs both the local build and the target.
  vi.stubEnv('TRACEBOOK_SIGNING_KEY', generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'));
  const { buildDemoLocally, loadDemoRows } = await import('@/lib/demo/transfer');
  const { tables } = await buildDemoLocally();
  const { db, pg } = createMemoryDb();
  try {
    await migrateDb(db, 'pglite');
    // The app registers the key and tenant on the target first; the load must tolerate that.
    await withDbHandle({ driver: 'pglite', db }, async () => {
      resetAppCache();
      await getApp();
      await loadDemoRows(db as never, tables);
      // signing_keys/tenants were created by the target itself (own created_at); everything else must match exactly.
      for (const [table, json] of Object.entries(tables).filter(([name]) => name !== 'signing_keys' && name !== 'tenants')) {
        const order = table === 'events' || table === 'checkpoints' ? ' ORDER BY seq' : '';
        const { rows } = await db.execute(sql.raw(
          `SELECT coalesce(jsonb_agg(to_jsonb(t)${order}), '[]'::jsonb)::text AS j FROM ${table} t`)) as { rows: { j: string }[] };
        expect(rows[0].j, table).toBe(json);
      }
      const verified = await verifyStoredChain(db as never, DEMO_TENANT.id);
      if (!verified.ok) throw new Error(verified.detail);
      expect(verified.headSeq).toBe((JSON.parse(tables.events) as unknown[]).length);
      expect(verified.checkpointsChecked).toBeGreaterThan(0);
    });
  } finally {
    resetAppCache();
    await pg.close();
  }
}, 180_000);
