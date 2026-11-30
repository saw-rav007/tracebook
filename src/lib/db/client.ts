// Server-only: picks the Postgres driver by environment.
//   DATABASE_URL set  -> Neon over WebSocket Pool (drizzle-orm/neon-serverless). Interactive
//                        transactions are required: the chain append takes an advisory lock,
//                        reads the head and inserts in one transaction (neon-http cannot).
//   tests (VITEST)    -> in-memory PGlite
//   otherwise         -> PGlite persisted in $PGLITE_DATA_DIR (default .data/pglite, gitignored)
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Pool, neonConfig } from '@neondatabase/serverless';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import ws from 'ws';
import { env } from '../env';
import * as schema from './schema';

export function createMemoryDb() {
  const pg = new PGlite();
  const db = drizzlePglite(pg, { schema });
  return { db, pg };
}

export type DbHandle =
  | { driver: 'pglite'; db: ReturnType<typeof drizzlePglite<typeof schema>> }
  | { driver: 'neon'; db: ReturnType<typeof drizzleNeon<typeof schema>> };

export function createNeonDb(connectionString: string): Extract<DbHandle, { driver: 'neon' }> {
  neonConfig.webSocketConstructor = ws;
  return { driver: 'neon', db: drizzleNeon(new Pool({ connectionString }), { schema }) };
}

function createDefault(): DbHandle {
  if (env.DATABASE_URL) return createNeonDb(env.DATABASE_URL);
  if (process.env.VITEST) return { driver: 'pglite', db: createMemoryDb().db };
  const dir = resolve(process.env.PGLITE_DATA_DIR ?? '.data/pglite');
  // PGlite creates the dir itself, not its parents. The path comes from server config, not users.
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  mkdirSync(dirname(dir), { recursive: true });
  return { driver: 'pglite', db: drizzlePglite(new PGlite(dir), { schema }) };
}

const cache = globalThis as typeof globalThis & { tracebookDb?: DbHandle };
const scopedDb = new AsyncLocalStorage<DbHandle>();

export function withDbHandle<T>(handle: DbHandle, work: () => Promise<T>): Promise<T> {
  return scopedDb.run(handle, work);
}

export function getDbHandle(): DbHandle {
  return scopedDb.getStore() ?? (cache.tracebookDb ??= createDefault());
}

export function getDb() {
  return getDbHandle().db;
}
