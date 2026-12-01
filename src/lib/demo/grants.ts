import { sql } from 'drizzle-orm';
import type { TxDb } from '../chain/store';

/** Least-privilege grants for the app role: no UPDATE/DELETE/TRUNCATE except approvals.used_at. Run as the owner. */
export async function grantAppRole(db: TxDb, appRole: string): Promise<void> {
  const role = sql.identifier(appRole);
  await db.transaction(async (tx) => {
    await tx.execute(sql`GRANT USAGE ON SCHEMA public TO ${role}`);
    await tx.execute(sql`
      GRANT SELECT, INSERT ON tenants, events, checkpoints, signing_keys, ap_approvals, ap_postings, ap_entries TO ${role}
    `);
    await tx.execute(sql`GRANT UPDATE (used_at) ON ap_approvals TO ${role}`);
  });
}
