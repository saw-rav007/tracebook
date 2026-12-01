import { sql } from 'drizzle-orm';
import { resetAppCache } from '../app';
import type { TxDb } from '../chain/store';
import { createMemoryDb, withDbHandle } from '../db/client';
import { seedDemo } from './seed';

// Insert order matters: events/checkpoints need the key and tenant, entries need postings.
const TABLES = ['signing_keys', 'tenants', 'events', 'checkpoints', 'ap_approvals', 'ap_postings', 'ap_entries'] as const;
// Already created by getApp() on the target before the copy.
const ALREADY_PRESENT = new Set<string>(['signing_keys', 'tenants']);

const rowsOf = <T>(result: unknown) => ((result as { rows?: T[] }).rows ?? (result as T[]));

/** Builds the demo (chain, signatures, postings) in an in-memory database and returns its rows per table as JSON. */
export async function buildDemoLocally(): Promise<{ summary: string; tables: Record<string, string> }> {
  const local = createMemoryDb();
  try {
    const summary = await withDbHandle({ driver: 'pglite', db: local.db }, async () => {
      resetAppCache();
      return seedDemo();
    });
    const tables: Record<string, string> = {};
    for (const table of TABLES) {
      const order = table === 'events' || table === 'checkpoints' ? ' ORDER BY seq' : '';
      const result = await local.db.execute(sql.raw(
        `SELECT coalesce(jsonb_agg(to_jsonb(t)${order}), '[]'::jsonb)::text AS j FROM ${table} t`));
      tables[table] = rowsOf<{ j: string }>(result)[0].j;
    }
    return { summary, tables };
  } finally {
    resetAppCache();
    await local.pg.close();
  }
}

/** Inserts the locally built rows into an already-migrated target in one transaction (one statement per table). */
export async function loadDemoRows(target: TxDb, tables: Record<string, string>): Promise<void> {
  await target.transaction(async (tx) => {
    for (const table of TABLES) {
      const ident = sql.identifier(table);
      const conflict = ALREADY_PRESENT.has(table) ? sql` ON CONFLICT DO NOTHING` : sql``;
      await tx.execute(sql`
        INSERT INTO ${ident} SELECT * FROM jsonb_populate_recordset(null::${ident}, ${tables[table]}::jsonb)${conflict}`);
    }
  });
}

/** Fast demo seeding for a network database: compute locally, load in one round trip per table. */
export async function seedDemoFast(target: TxDb): Promise<string> {
  const { summary, tables } = await buildDemoLocally();
  await loadDemoRows(target, tables);
  return `${summary} (built locally, loaded in one transaction)`;
}
