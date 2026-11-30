/**
 * Evidence pack builder. The zip writer, canonical JSON and manifest message come from
 * verify.mjs itself, so the builder and the offline verifier cannot drift apart.
 */
import { createHash, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { GENESIS, toHex, type SigningKey } from '@/lib/chain/core';
import {
  checkpointHead,
  readCheckpoints,
  readEvents,
  readPublicKeys,
  type StoredEvent,
  type TxDb,
} from '@/lib/chain/store';
import { canonicalize, manifestMessage, PACK_FORMAT, zipStore } from './verify.mjs';
import { mappingMarkdown } from './mapping';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export function verifierSource(): Buffer {
  return readFileSync(join(process.cwd(), 'src', 'lib', 'export', 'verify.mjs'));
}

const rowsOf = <T>(res: unknown): T[] => {
  const r = res as { rows?: T[] } | T[];
  return Array.isArray(r) ? r : (r.rows ?? []);
};

/** Seq range bounded by received_at (server clock). Seq order is what the chain proves. */
async function seqRange(db: TxDb, tenantId: string, from?: string, to?: string) {
  const [r] = rowsOf<{ lo: string | number | null; hi: string | number | null }>(
    await db.execute(sql`
      SELECT min(seq) AS lo, max(seq) AS hi FROM events
      WHERE tenant_id = ${tenantId}
        ${from ? sql`AND received_at >= ${from}` : sql``}
        ${to ? sql`AND received_at < ${to}` : sql``}`),
  );
  if (!r || r.lo === null || r.hi === null) return null;
  return { fromSeq: Number(r.lo), toSeq: Number(r.hi) };
}

export interface BuiltPack {
  zip: Buffer;
  filename: string;
  manifest: Record<string, unknown>;
}

export async function buildEvidencePack(
  db: TxDb,
  tenantId: string,
  opts: { key: SigningKey; from?: string; to?: string; now?: () => Date },
): Promise<BuiltPack> {
  const now = opts.now ?? (() => new Date());
  await checkpointHead(db, tenantId, opts.key, now); // every export seals the head first

  const range = await seqRange(db, tenantId, opts.from, opts.to);
  const events: StoredEvent[] = range ? await readEvents(db, tenantId, range) : [];
  const fromSeq = range?.fromSeq ?? 1;
  const toSeq = range?.toSeq ?? 0;
  const checkpoints = range ? await readCheckpoints(db, tenantId, range) : [];
  const keys = await readPublicKeys(db);

  const line = (e: StoredEvent) =>
    canonicalize({
      tenant_id: e.tenant_id,
      seq: e.seq,
      decision_id: e.decision_id,
      kind: e.kind,
      system_id: e.system_id,
      system_version: e.system_version,
      actor: e.actor,
      model: e.model,
      payload: e.payload,
      payload_sha256: e.payload_sha256,
      occurred_at: e.occurred_at,
      received_at: e.received_at,
      idempotency_key: e.idempotency_key,
      prev_hash: e.prev_hash,
      hash: e.hash,
    });
  const byKind: Record<string, number> = {};
  for (const e of events) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;

  const generatedAt = now().toISOString();
  const files: [string, Buffer][] = [
    [
      'MAPPING.md',
      Buffer.from(
        mappingMarkdown({ tenantId, fromSeq, toSeq, from: opts.from, to: opts.to, byKind, generatedAt, events }),
        'utf8',
      ),
    ],
    ['events.jsonl', Buffer.from(events.map((e) => line(e) + '\n').join(''), 'utf8')],
    ['checkpoints.json', Buffer.from(JSON.stringify(checkpoints, null, 2) + '\n', 'utf8')],
    ['public-keys.json', Buffer.from(JSON.stringify(keys, null, 2) + '\n', 'utf8')],
    ['verify.mjs', verifierSource()],
  ];

  const body: Record<string, unknown> = {
    format: PACK_FORMAT,
    tenant_id: tenantId,
    generated_at: generatedAt,
    range: { from: opts.from ?? null, to: opts.to ?? null, from_seq: fromSeq, to_seq: toSeq },
    counts: { events: events.length, checkpoints: checkpoints.length, by_kind: byKind },
    start_prev_hash: events[0]?.prev_hash ?? toHex(GENESIS),
    end_hash: events.at(-1)?.hash ?? null,
    canonicalization: 'RFC 8785 (JCS)',
    event_hash: 'SHA-256(prev_hash || JCS(content)); content excludes received_at, prev_hash, hash',
    checkpoint_signature: 'Ed25519(JCS({tenant_id, seq, head_hash_hex, signed_at, key_id}))',
    files: files.map(([name, data]) => ({ name, bytes: data.length, sha256: sha256(data) })),
  };
  const signature = sign(null, manifestMessage(body), opts.key.privateKey).toString('base64');
  const manifest = { ...body, signature: { alg: 'Ed25519', key_id: opts.key.keyId, value: signature } };

  const zip = zipStore([
    ...files.map(([name, data]) => ({ name, data })),
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') },
  ]);
  const stamp = generatedAt.replace(/[:.]/g, '-');
  return { zip, filename: `tracebook-${tenantId}-${fromSeq}-${toSeq}-${stamp}.zip`, manifest };
}
