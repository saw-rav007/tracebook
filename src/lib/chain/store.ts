/**
 * Chain writer + DB reader/verifier. The only code path that inserts events or checkpoints.
 *
 * Append runs in ONE transaction under a per-tenant advisory lock, so seq numbers and prev_hash
 * links are strictly ordered even with concurrent ingest. The DB itself also refuses UPDATE,
 * DELETE and TRUNCATE (drizzle/0001_append_only.sql) and refuses an INSERT whose seq/prev_hash
 * does not extend the current head.
 */
import { sql } from 'drizzle-orm';
import type { JsonValue } from '@/lib/canonical';
import {
  GENESIS,
  eventHash,
  fromHex,
  signCheckpoint,
  toHex,
  verifyChain,
  type ChainContent,
  type ChainRow,
  type Checkpoint,
  type EventKind,
  type PublicKeyEntry,
  type SigningKey,
  type VerifyResult,
} from './core';

/** Minimal surface shared by drizzle's PGlite and neon-serverless databases and their tx. */
export interface SqlRunner {
  execute(query: ReturnType<typeof sql>): Promise<unknown>;
}
export interface TxDb extends SqlRunner {
  transaction<T>(fn: (tx: SqlRunner) => Promise<T>): Promise<T>;
}

const rowsOf = <T>(res: unknown): T[] => {
  const r = res as { rows?: T[] } | T[];
  return Array.isArray(r) ? r : (r.rows ?? []);
};

/** bytea from either driver: Uint8Array / Buffer, or Postgres hex text "\x...". */
export function bytesFrom(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'string' && v.startsWith('\\x')) return fromHex(v.slice(2));
  throw new Error('unexpected bytea value');
}
const hexFrom = (v: unknown) => toHex(bytesFrom(v));

/** An event after validation + redaction, before it has a seq. */
export interface PreparedEvent {
  decision_id: string;
  kind: EventKind;
  system_id: string;
  system_version: string;
  actor: string;
  model: JsonValue;
  payload: JsonValue;
  payload_sha256: string;
  occurred_at: string; // ISO with ms, UTC
  idempotency_key: string;
}

export interface AppendResult {
  seq: number;
  duplicate: boolean;
}

export interface CheckpointPolicy {
  everyEvents: number; // N
  maxAgeMs: number; // hourly
}
export const DEFAULT_POLICY: CheckpointPolicy = { everyEvents: 500, maxAgeMs: 60 * 60 * 1000 };

export async function registerSigningKey(db: SqlRunner, key: SigningKey) {
  await db.execute(sql`
    INSERT INTO signing_keys (key_id, public_key_spki) VALUES (${key.keyId}, ${key.publicKeySpki})
    ON CONFLICT (key_id) DO NOTHING`);
}

const lock = (db: SqlRunner, tenantId: string) =>
  db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId}))`);

async function headOf(db: SqlRunner, tenantId: string): Promise<{ seq: number; hash: Uint8Array }> {
  const [h] = rowsOf<{ seq: string | number; hash: unknown }>(
    await db.execute(sql`SELECT seq, hash FROM events WHERE tenant_id = ${tenantId} ORDER BY seq DESC LIMIT 1`),
  );
  return h ? { seq: Number(h.seq), hash: bytesFrom(h.hash) } : { seq: 0, hash: GENESIS };
}

async function lastCheckpoint(db: SqlRunner, tenantId: string) {
  const [c] = rowsOf<{ seq: string | number; signed_at: string }>(
    await db.execute(sql`
      SELECT seq, to_char(signed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS signed_at
      FROM checkpoints WHERE tenant_id = ${tenantId} ORDER BY seq DESC LIMIT 1`),
  );
  return c ? { seq: Number(c.seq), signedAt: c.signed_at } : null;
}

/** received_at of the tenant's first event (ms), so a chain that was never sealed still gets an hourly checkpoint. */
async function firstReceivedMs(db: SqlRunner, tenantId: string, fallback: Date): Promise<number> {
  const [r] = rowsOf<{ at: string | null }>(
    await db.execute(sql`
      SELECT to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM events WHERE tenant_id = ${tenantId} AND seq = 1`),
  );
  return r?.at ? Date.parse(r.at) : fallback.getTime();
}

async function insertCheckpoint(db: SqlRunner, cp: Checkpoint) {
  await db.execute(sql`
    INSERT INTO checkpoints (tenant_id, seq, head_hash, signed_at, key_id, signature)
    VALUES (${cp.tenant_id}, ${cp.seq}, ${Buffer.from(fromHex(cp.head_hash))}, ${cp.signed_at}, ${cp.key_id}, ${cp.signature})`);
}

/**
 * Append a batch. Returns one result per input, in input order. An idempotency key that already
 * exists (in the DB or earlier in the same batch) returns the stored seq and writes nothing.
 */
export async function appendEvents(
  db: TxDb,
  tenantId: string,
  events: PreparedEvent[],
  opts: { key: SigningKey; policy?: CheckpointPolicy; now?: () => Date },
): Promise<{ results: AppendResult[]; checkpoint: Checkpoint | null }> {
  const policy = opts.policy ?? DEFAULT_POLICY;
  const now = opts.now ?? (() => new Date());
  if (!events.length) return { results: [], checkpoint: null };

  return db.transaction(async (tx) => {
    await lock(tx, tenantId);
    const keys = [...new Set(events.map((e) => e.idempotency_key))];
    const existing = new Map<string, number>();
    for (const r of rowsOf<{ idempotency_key: string; seq: string | number }>(
      await tx.execute(sql`
        SELECT idempotency_key, seq FROM events
        WHERE tenant_id = ${tenantId} AND idempotency_key IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`),
    )) {
      existing.set(r.idempotency_key, Number(r.seq));
    }

    const head = await headOf(tx, tenantId);
    let seq = head.seq;
    let prev = head.hash;
    const results: AppendResult[] = [];
    const values: ReturnType<typeof sql>[] = [];
    for (const e of events) {
      const known = existing.get(e.idempotency_key);
      if (known !== undefined) {
        results.push({ seq: known, duplicate: true });
        continue;
      }
      seq += 1;
      const content: ChainContent = { tenant_id: tenantId, seq, ...e };
      const hash = eventHash(prev, content);
      values.push(sql`(${tenantId}, ${seq}, ${e.decision_id}, ${e.kind}, ${e.system_id}, ${e.system_version},
        ${e.actor}, ${e.model === null ? null : JSON.stringify(e.model)}::jsonb, ${JSON.stringify(e.payload)}::jsonb,
        ${e.payload_sha256}, ${e.occurred_at}, ${e.idempotency_key}, ${Buffer.from(prev)}, ${Buffer.from(hash)})`);
      existing.set(e.idempotency_key, seq);
      results.push({ seq, duplicate: false });
      prev = hash;
    }
    if (values.length) {
      await tx.execute(sql`
        INSERT INTO events (tenant_id, seq, decision_id, kind, system_id, system_version, actor, model, payload,
          payload_sha256, occurred_at, idempotency_key, prev_hash, hash)
        VALUES ${sql.join(values, sql`, `)}`);
    }

    let checkpoint: Checkpoint | null = null;
    if (seq > head.seq) {
      const last = await lastCheckpoint(tx, tenantId);
      const t = now();
      const due =
        seq - (last?.seq ?? 0) >= policy.everyEvents ||
        (last !== null && t.getTime() - Date.parse(last.signedAt) >= policy.maxAgeMs) ||
        (last === null && t.getTime() - (await firstReceivedMs(tx, tenantId, t)) >= policy.maxAgeMs);
      if (due) {
        checkpoint = signCheckpoint(opts.key, { tenant_id: tenantId, seq, head_hash: toHex(prev), signed_at: t.toISOString() });
        await insertCheckpoint(tx, checkpoint);
      }
    }
    return { results, checkpoint };
  });
}

/** Sign the current head if it is not already checkpointed (export, admin, hourly job). */
export async function checkpointHead(
  db: TxDb,
  tenantId: string,
  key: SigningKey,
  now: () => Date = () => new Date(),
): Promise<Checkpoint | null> {
  return db.transaction(async (tx) => {
    await lock(tx, tenantId);
    const head = await headOf(tx, tenantId);
    if (head.seq === 0) return null;
    const last = await lastCheckpoint(tx, tenantId);
    if (last?.seq === head.seq) return (await readCheckpoints(tx, tenantId, { fromSeq: head.seq })).at(0) ?? null;
    const cp = signCheckpoint(key, { tenant_id: tenantId, seq: head.seq, head_hash: toHex(head.hash), signed_at: now().toISOString() });
    await insertCheckpoint(tx, cp);
    return cp;
  });
}

interface RawEvent {
  tenant_id: string;
  seq: string | number;
  decision_id: string;
  kind: EventKind;
  system_id: string;
  system_version: string;
  actor: string;
  model: JsonValue;
  payload: JsonValue;
  payload_sha256: string;
  occurred_at: string;
  received_at: string;
  idempotency_key: string;
  prev_hash: unknown;
  hash: unknown;
}

export interface StoredEvent extends ChainRow {
  received_at: string;
}

const ISO = (col: string) => sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

export async function readEvents(
  db: SqlRunner,
  tenantId: string,
  range: { fromSeq?: number; toSeq?: number; decisionId?: string; systemId?: string } = {},
): Promise<StoredEvent[]> {
  const rows = rowsOf<RawEvent>(
    await db.execute(sql`
      SELECT tenant_id, seq, decision_id, kind, system_id, system_version, actor, model, payload, payload_sha256,
        ${ISO('occurred_at')} AS occurred_at, ${ISO('received_at')} AS received_at, idempotency_key, prev_hash, hash
      FROM events
      WHERE tenant_id = ${tenantId}
        AND seq >= ${range.fromSeq ?? 1} AND seq <= ${range.toSeq ?? Number.MAX_SAFE_INTEGER}
        ${range.decisionId ? sql`AND decision_id = ${range.decisionId}` : sql``}
        ${range.systemId ? sql`AND system_id = ${range.systemId}` : sql``}
      ORDER BY seq`),
  );
  return rows.map((r) => ({
    ...r,
    seq: Number(r.seq),
    model: r.model ?? null,
    prev_hash: hexFrom(r.prev_hash),
    hash: hexFrom(r.hash),
  }));
}

export async function readCheckpoints(
  db: SqlRunner,
  tenantId: string,
  range: { fromSeq?: number; toSeq?: number } = {},
): Promise<Checkpoint[]> {
  const rows = rowsOf<{ tenant_id: string; seq: string | number; head_hash: unknown; signed_at: string; key_id: string; signature: string }>(
    await db.execute(sql`
      SELECT tenant_id, seq, head_hash, ${ISO('signed_at')} AS signed_at, key_id, signature
      FROM checkpoints
      WHERE tenant_id = ${tenantId} AND seq >= ${range.fromSeq ?? 1} AND seq <= ${range.toSeq ?? Number.MAX_SAFE_INTEGER}
      ORDER BY seq`),
  );
  return rows.map((r) => ({ ...r, seq: Number(r.seq), head_hash: hexFrom(r.head_hash) }));
}

export async function readPublicKeys(db: SqlRunner): Promise<PublicKeyEntry[]> {
  return rowsOf<PublicKeyEntry>(await db.execute(sql`SELECT key_id, public_key_spki FROM signing_keys ORDER BY created_at, key_id`));
}

/** Verify the whole stored chain for a tenant straight from the DB. */
export async function verifyStoredChain(db: SqlRunner, tenantId: string): Promise<VerifyResult> {
  const [rows, cps, keys] = await Promise.all([readEvents(db, tenantId), readCheckpoints(db, tenantId), readPublicKeys(db)]);
  return verifyChain(rows, cps, keys, { tenantId });
}
