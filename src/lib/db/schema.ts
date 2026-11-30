import { Buffer } from "node:buffer";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

export const bytea = customType<{ data: Uint8Array; driverData: Uint8Array | Buffer | string }>({
  dataType: () => "bytea",
  fromDriver(value) {
    if (typeof value === "string") {
      if (!value.startsWith("\\x")) throw new Error("Expected PostgreSQL bytea hex output");
      return new Uint8Array(Buffer.from(value.slice(2), "hex"));
    }
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  },
  toDriver: (value) => Buffer.from(value),
});

export const tenants = pgTable("tenants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  api_key_id: text("api_key_id").notNull().unique(),
  hmac_secret_ref: text("hmac_secret_ref").notNull(),
  redaction_rules: jsonb("redaction_rules")
    .notNull()
    .default(sql`'[]'::jsonb`),
  hash_salt: text("hash_salt").notNull(),
  created_at: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

export const events = pgTable(
  "events",
  {
    tenant_id: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    seq: bigint("seq", { mode: "number" }).notNull(),
    decision_id: text("decision_id").notNull(),
    kind: text("kind").notNull(),
    system_id: text("system_id").notNull(),
    system_version: text("system_version").notNull(),
    actor: text("actor").notNull(),
    model: jsonb("model"),
    payload: jsonb("payload").notNull(),
    payload_sha256: text("payload_sha256").notNull(),
    occurred_at: timestamp("occurred_at", {
      withTimezone: true,
      precision: 3,
      mode: "string",
    }).notNull(),
    received_at: timestamp("received_at", { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    idempotency_key: text("idempotency_key").notNull(),
    prev_hash: bytea("prev_hash").notNull(),
    hash: bytea("hash").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenant_id, table.seq] }),
    unique().on(table.tenant_id, table.idempotency_key),
    index("events_tenant_decision_idx").on(table.tenant_id, table.decision_id),
    index("events_tenant_received_idx").on(table.tenant_id, table.received_at),
    check(
      "events_kind_check",
      sql`${table.kind} in ('input', 'retrieval', 'model_call', 'tool_call', 'output', 'human_review', 'disclosure')`,
    ),
    check("events_seq_check", sql`${table.seq} >= 1`),
    check("events_hash_length_check", sql`octet_length(${table.hash}) = 32`),
    check("events_prev_hash_length_check", sql`octet_length(${table.prev_hash}) = 32`),
  ],
);

export const signingKeys = pgTable("signing_keys", {
  key_id: text("key_id").primaryKey(),
  public_key_spki: text("public_key_spki").notNull(),
  created_at: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  retired_at: timestamp("retired_at", { withTimezone: true, precision: 3 }),
});

export const checkpoints = pgTable(
  "checkpoints",
  {
    tenant_id: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    seq: bigint("seq", { mode: "number" }).notNull(),
    head_hash: bytea("head_hash").notNull(),
    signed_at: timestamp("signed_at", {
      withTimezone: true,
      precision: 3,
      mode: "string",
    }).notNull(),
    key_id: text("key_id")
      .notNull()
      .references(() => signingKeys.key_id),
    signature: text("signature").notNull(),
  },
  (table) => [primaryKey({ columns: [table.tenant_id, table.seq] })],
);

export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;
export type EventRow = typeof events.$inferSelect;
export type NewEventRow = typeof events.$inferInsert;
export type CheckpointRow = typeof checkpoints.$inferSelect;
export type SigningKeyRow = typeof signingKeys.$inferSelect;
