import { join } from "node:path";
import type { NeonDatabase } from "drizzle-orm/neon-serverless";
import { migrate as migrateNeon } from "drizzle-orm/neon-serverless/migrator";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";

export async function migrateDb<TSchema extends Record<string, unknown>>(
  ...[db, driver]: [PgliteDatabase<TSchema>, "pglite"] | [NeonDatabase<TSchema>, "neon"]
): Promise<void> {
  const config = { migrationsFolder: join(process.cwd(), "drizzle") };
  if (driver === "pglite") {
    await migratePglite(db, config);
  } else {
    await migrateNeon(db, config);
  }
}
