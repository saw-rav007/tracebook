import { sql } from 'drizzle-orm';
import { getApp, resetAppCache } from '../app';
import type { TxDb } from '../chain/store';
import { createNeonDb, getDbHandle, withDbHandle } from '../db/client';
import { runDemoMutation } from '../invoice/pipeline';
import { getSigningKey } from '../keys';
import { DEMO_TENANT } from '../tenants';
import { seedDemo } from './seed';

async function rebuildDemo(): Promise<string> {
  const db: TxDb = getDbHandle().db;
  const appRole = process.env.TRACEBOOK_APP_ROLE;
  await db.transaction(async (tx) => {
    const { rows: [schema] } = await tx.execute(sql`
      SELECT to_regclass('public.tenants') AS tenants
    `) as { rows: { tenants: string | null }[] };
    if (schema.tenants !== null) {
      // Prevent a tenant insert between checking the table and dropping it.
      await tx.execute(sql`LOCK TABLE public.tenants IN ACCESS EXCLUSIVE MODE`);
      const { rows } = await tx.execute(sql`
        SELECT 1 FROM public.tenants WHERE id <> ${DEMO_TENANT.id} LIMIT 1
      `) as { rows: unknown[] };
      if (rows.length) throw new Error('Demo reset refused: database contains a foreign tenant');
    }
    if (appRole) {
      const { rows } = await tx.execute(sql`
        SELECT 1 FROM pg_roles WHERE rolname = ${appRole} AND rolname <> current_user
      `) as { rows: unknown[] };
      if (!rows.length) throw new Error('Demo reset requires an existing app role distinct from the owner');
    }
    // Validate signing and intake configuration before discarding the existing demo.
    getSigningKey();
    if (!process.env.DEMO_TENANT_HMAC_SECRET) throw new Error('Demo reset requires DEMO_TENANT_HMAC_SECRET');

    await tx.execute(sql`DROP SCHEMA public CASCADE`);
    await tx.execute(sql`CREATE SCHEMA public`);
    await tx.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);
  });

  resetAppCache();
  await getApp(); // Reapply migrations and register the demo tenant and signing key.
  if (appRole) {
    const role = sql.identifier(appRole);
    await db.transaction(async (tx) => {
      await tx.execute(sql`GRANT USAGE ON SCHEMA public TO ${role}`);
      await tx.execute(sql`
        GRANT SELECT, INSERT ON tenants, events, checkpoints, signing_keys, ap_approvals, ap_postings, ap_entries TO ${role}
      `);
      await tx.execute(sql`GRANT UPDATE (used_at) ON ap_approvals TO ${role}`);
    });
  }
  return seedDemo();
}

export async function resetDemo({ databaseUrl }: { databaseUrl?: string } = {}): Promise<string> {
  if (process.env.DEMO_MODE !== '1') throw new Error('Demo reset requires DEMO_MODE=1');

  return runDemoMutation(async () => {
    if (!databaseUrl) return rebuildDemo();
    const owner = createNeonDb(databaseUrl);
    try {
      return await withDbHandle(owner, rebuildDemo);
    } finally {
      await owner.db.$client.end();
    }
  });
}
