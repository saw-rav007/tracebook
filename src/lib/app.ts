import type { SigningKey } from '@/lib/chain/core';
import { registerSigningKey, type TxDb } from '@/lib/chain/store';
import { getDbHandle } from '@/lib/db/client';
import { migrateDb } from '@/lib/db/migrate';
import { createIngestHandler } from '@/lib/ingest/handler';
import { getSigningKey } from '@/lib/keys';
import { DEMO_TENANT, ensureTenant } from '@/lib/tenants';

interface App {
  db: TxDb;
  signingKey: SigningKey;
}

const cache = globalThis as typeof globalThis & {
  tracebookApp?: Promise<App>;
  tracebookIngestHandler?: Promise<ReturnType<typeof createIngestHandler>>;
};

async function initializeApp(): Promise<App> {
  const { db, driver } = getDbHandle();
  // Narrow the discriminated handle so the database and migrator stay paired.
  if (driver === 'pglite') await migrateDb(db, driver);
  else await migrateDb(db, driver);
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
  // A failed init (e.g. missing key) must not be cached forever: retry on the next request.
  return (cache.tracebookApp ??= initializeApp().catch((e: unknown) => {
    cache.tracebookApp = undefined;
    cache.tracebookIngestHandler = undefined;
    throw e;
  }));
}

export function getIngestHandler(): Promise<ReturnType<typeof createIngestHandler>> {
  return (cache.tracebookIngestHandler ??= getApp().then(createIngestHandler));
}
