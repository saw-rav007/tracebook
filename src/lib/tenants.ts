import { sql } from 'drizzle-orm';
import type { SqlRunner } from '@/lib/chain/store';
import { getTenantRules } from '@/lib/ingest/redact';

export const DEMO_TENANT = {
  id: 'northbeam-demo',
  name: 'Northbeam Supplies (fictional)',
  api_key_id: 'tbk_northbeam_demo',
  hmac_secret_ref: 'env:DEMO_TENANT_HMAC_SECRET',
};

interface Tenant {
  id: string;
  hmac_secret_ref: string;
  redaction_rules: unknown;
  hash_salt: string;
}

export function resolveSecret(ref: string): string {
  const name = /^env:([A-Z0-9_]+)$/.exec(ref)?.[1];
  if (!name) throw new Error('Invalid tenant secret reference');
  const secret = process.env[name];
  if (!secret) throw new Error('Tenant secret is missing');
  return secret;
}

export async function findTenantByKeyId(db: SqlRunner, keyId: string): Promise<Tenant | null> {
  const result = await db.execute(sql`
    SELECT id, hmac_secret_ref, redaction_rules, hash_salt
    FROM tenants WHERE api_key_id = ${keyId}
  `) as { rows: Tenant[] } | Tenant[];
  return (Array.isArray(result) ? result : result.rows)[0] ?? null;
}

export async function ensureTenant(db: SqlRunner, tenant: Tenant & { name: string; api_key_id: string }) {
  getTenantRules(tenant.id, tenant.redaction_rules);
  await db.execute(sql`
    INSERT INTO tenants (id, name, api_key_id, hmac_secret_ref, hash_salt, redaction_rules)
    VALUES (
      ${tenant.id}, ${tenant.name}, ${tenant.api_key_id}, ${tenant.hmac_secret_ref},
      ${tenant.hash_salt}, ${JSON.stringify(tenant.redaction_rules)}::jsonb
    )
    ON CONFLICT DO NOTHING
  `);
}
