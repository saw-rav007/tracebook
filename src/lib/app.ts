import { sql } from 'drizzle-orm';
import type { SigningKey } from '@/lib/chain/core';
import { registerSigningKey, type TxDb } from '@/lib/chain/store';
import { getDbHandle, type DbHandle } from '@/lib/db/client';
import { migrateDb } from '@/lib/db/migrate';
import { createIngestHandler } from '@/lib/ingest/handler';
import { getSigningKey } from '@/lib/keys';
import { DEMO_TENANT, ensureTenant } from '@/lib/tenants';

interface App {
  db: TxDb;
  signingKey: SigningKey;
}

interface AppCache {
  app?: Promise<App>;
  ingest?: Promise<ReturnType<typeof createIngestHandler>>;
}

const cache = globalThis as typeof globalThis & { tracebookApps?: WeakMap<DbHandle, AppCache> };

function getAppCache(handle: DbHandle): AppCache {
  const apps = (cache.tracebookApps ??= new WeakMap());
  const existing = apps.get(handle);
  if (existing) return existing;
  const state: AppCache = {};
  apps.set(handle, state);
  return state;
}

export function resetAppCache(): void {
  cache.tracebookApps = undefined;
}

async function initializeApp({ db, driver }: DbHandle): Promise<App> {
  // Narrow the discriminated handle so the database and migrator stay paired.
  if (driver === 'pglite') {
    await migrateDb(db, driver);
  } else {
    const appRole = process.env.TRACEBOOK_APP_ROLE;
    // The restricted role uses the schema already migrated by its owner.
    const restricted = appRole && (await db.execute<{ restricted: boolean }>(
      sql`SELECT current_user::text = ${appRole} AS restricted`,
    )).rows[0]?.restricted;
    if (!restricted) await migrateDb(db, driver);
  }
  const signingKey = getSigningKey();
  await registerSigningKey(db, signingKey);
  await ensureTenant(db, {
    ...DEMO_TENANT,
    hash_salt: process.env.DEMO_TENANT_HASH_SALT ?? 'northbeam-demo-salt-v1',
    redaction_rules: [],
  });
  return { db, signingKey };
}

export function getApp(): Promise<App> {
  const handle = getDbHandle();
  const state = getAppCache(handle);
  // A failed init (e.g. missing key) must not be cached forever: retry on the next request.
  return (state.app ??= initializeApp(handle).catch((e: unknown) => {
    state.app = undefined;
    state.ingest = undefined;
    throw e;
  }));
}

export function getIngestHandler(): Promise<ReturnType<typeof createIngestHandler>> {
  const state = getAppCache(getDbHandle());
  return (state.ingest ??= getApp().then(createIngestHandler));
}
