// The Node filesystem path keeps this module out of client bundles.
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { neon } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-http";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { env } from "../env";
import * as schema from "./schema";

export function createMemoryDb() {
  const pg = new PGlite();
  const db = drizzlePglite(pg, { schema });
  return { db, pg };
}

function createDefaultDb() {
  if (env.DATABASE_URL) {
    return drizzleNeon(neon(env.DATABASE_URL), { schema });
  }

  if (process.env.VITEST) {
    return createMemoryDb().db;
  }

  return drizzlePglite(new PGlite(resolve(".data/pglite")), { schema });
}

const dbCache = globalThis as typeof globalThis & {
  tracebookDb?: ReturnType<typeof createDefaultDb>;
};

export function getDb() {
  return (dbCache.tracebookDb ??= createDefaultDb());
}
