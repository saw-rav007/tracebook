import { expect, it } from "vitest";
import { createMemoryDb } from "@/lib/db/client";
import { migrateDb } from "@/lib/db/migrate";
import { events, signingKeys, tenants } from "@/lib/db/schema";

it("migrates an empty PGlite database and stores schema rows", async () => {
  const { db, pg } = createMemoryDb();
  try {
    await migrateDb(db, "pglite");

    const { rows } = await pg.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `);
    expect(rows.map((row) => row.table_name)).toEqual([
      "ap_approvals",
      "ap_entries",
      "ap_postings",
      "checkpoints",
      "events",
      "signing_keys",
      "tenants",
    ]);

    const [tenant] = await db
      .insert(tenants)
      .values({
        id: "northbeam-demo",
        name: "Northbeam Demo",
        api_key_id: "test-api-key-id",
        hmac_secret_ref: "test-secret-ref",
        hash_salt: "test-salt",
      })
      .returning();
    expect(tenant).toMatchObject({ id: "northbeam-demo", redaction_rules: [] });
    expect(tenant.created_at).toBeInstanceOf(Date);

    const [signingKey] = await db
      .insert(signingKeys)
      .values({
        key_id: "test-signing-key",
        public_key_spki: "MCowBQYDK2VwAyEAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
      })
      .returning();
    expect(signingKey).toMatchObject({ key_id: "test-signing-key", retired_at: null });

    const prevHash = new Uint8Array(32);
    const hash = Uint8Array.from({ length: 32 }, (_, index) => 224 + index);
    const [event] = await db
      .insert(events)
      .values({
        tenant_id: tenant.id,
        seq: 1,
        decision_id: "test-decision",
        kind: "input",
        system_id: "test-system",
        system_version: "1",
        actor: "system",
        payload: {},
        payload_sha256: "00".repeat(32),
        occurred_at: "2026-11-30T00:00:00.123Z",
        idempotency_key: "test-event",
        prev_hash: prevHash,
        hash,
      })
      .returning();
    expect(event.seq).toBe(1);
    expect(event.prev_hash).toEqual(prevHash);
    expect(event.hash).toEqual(hash);
  } finally {
    await pg.close();
  }
});
