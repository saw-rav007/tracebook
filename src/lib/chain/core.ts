/**
 * Hash chain + checkpoint primitives. Pure: no DB, no env. Shared by the writer, the verifier,
 * the tamper suite and (as a copy) the evidence pack's verify.mjs.
 *
 *   hash_n = SHA-256(prev_hash || JCS(content_n))      genesis prev_hash = 32 zero bytes
 *   checkpoint.signature = Ed25519(JCS({tenant_id, seq, head_hash_hex, signed_at, key_id}))
 *
 * `received_at` is deliberately outside `content` (server clock); it is stored but not chained.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { canonicalBytes, type JsonValue } from '@/lib/canonical';

export const GENESIS = new Uint8Array(32);

export const EVENT_KINDS = [
  'input',
  'retrieval',
  'model_call',
  'tool_call',
  'output',
  'human_review',
  'disclosure',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** Exactly the fields that are hashed. Order is irrelevant (JCS sorts). */
export interface ChainContent {
  tenant_id: string;
  seq: number;
  decision_id: string;
  kind: EventKind;
  system_id: string;
  system_version: string;
  actor: string;
  model: JsonValue; // {provider,name,version,params} or null
  payload: JsonValue; // already redacted
  payload_sha256: string; // hex, of unredacted payload, salted per tenant
  occurred_at: string; // ISO-8601 UTC with milliseconds (Date#toISOString)
  idempotency_key: string;
}

/** A stored row as the verifier sees it. Hashes are lowercase hex. */
export interface ChainRow extends ChainContent {
  prev_hash: string;
  hash: string;
}

export interface Checkpoint {
  tenant_id: string;
  seq: number;
  head_hash: string; // hex
  signed_at: string; // ISO
  key_id: string;
  signature: string; // base64
}

export interface PublicKeyEntry {
  key_id: string;
  public_key_spki: string; // base64 DER
}

export type BreakKind = 'modified' | 'missing' | 'inserted' | 'reordered' | 'truncated' | 'bad_checkpoint';

export type VerifyResult =
  | { ok: true; checked: number; headSeq: number; headHash: string; checkpointsChecked: number }
  | { ok: false; firstBadSeq: number; kind: BreakKind; detail: string; checked: number };

export const toHex = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
export const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

export function contentOf(row: ChainContent): ChainContent {
  return {
    tenant_id: row.tenant_id,
    seq: row.seq,
    decision_id: row.decision_id,
    kind: row.kind,
    system_id: row.system_id,
    system_version: row.system_version,
    actor: row.actor,
    model: row.model,
    payload: row.payload,
    payload_sha256: row.payload_sha256,
    occurred_at: row.occurred_at,
    idempotency_key: row.idempotency_key,
  };
}

export function eventHash(prevHash: Uint8Array, content: ChainContent): Uint8Array {
  if (prevHash.length !== 32) throw new Error('prev_hash must be 32 bytes');
  const h = createHash('sha256');
  h.update(prevHash);
  h.update(canonicalBytes(contentOf(content)));
  return new Uint8Array(h.digest());
}

/** Build a well-formed chain from contents (used by tests, tamper suite and the writer). */
export function linkChain(contents: ChainContent[], startPrev: Uint8Array = GENESIS): ChainRow[] {
  let prev = startPrev;
  return contents.map((c) => {
    const hash = eventHash(prev, c);
    const row: ChainRow = { ...contentOf(c), prev_hash: toHex(prev), hash: toHex(hash) };
    prev = hash;
    return row;
  });
}

// ---------- keys & checkpoints ----------

export interface SigningKey {
  keyId: string;
  privateKey: KeyObject;
  publicKeySpki: string; // base64 DER
}

export function keyIdFor(spkiB64: string): string {
  return 'tb-' + createHash('sha256').update(Buffer.from(spkiB64, 'base64')).digest('hex').slice(0, 16);
}

export function loadSigningKey(pkcs8B64: string): SigningKey {
  const privateKey = createPrivateKey({ key: Buffer.from(pkcs8B64, 'base64'), format: 'der', type: 'pkcs8' });
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
  return { keyId: keyIdFor(spki), privateKey, publicKeySpki: spki };
}

export function checkpointMessage(cp: Omit<Checkpoint, 'signature' | 'head_hash'> & { head_hash: string }) {
  return canonicalBytes({
    tenant_id: cp.tenant_id,
    seq: cp.seq,
    head_hash_hex: cp.head_hash,
    signed_at: cp.signed_at,
    key_id: cp.key_id,
  });
}

export function signCheckpoint(
  key: SigningKey,
  fields: { tenant_id: string; seq: number; head_hash: string; signed_at: string },
): Checkpoint {
  const base = { ...fields, key_id: key.keyId };
  const signature = sign(null, checkpointMessage(base), key.privateKey).toString('base64');
  return { ...base, signature };
}

export function verifyCheckpointSignature(cp: Checkpoint, keys: Map<string, KeyObject>): boolean {
  const pub = keys.get(cp.key_id);
  if (!pub) return false;
  try {
    return verify(null, checkpointMessage(cp), pub, Buffer.from(cp.signature, 'base64'));
  } catch {
    return false;
  }
}

export function publicKeyMap(entries: PublicKeyEntry[]): Map<string, KeyObject> {
  const m = new Map<string, KeyObject>();
  for (const e of entries) {
    // A key entry only counts if its id really is the fingerprint of its key.
    if (keyIdFor(e.public_key_spki) !== e.key_id) continue;
    m.set(e.key_id, createPublicKey({ key: Buffer.from(e.public_key_spki, 'base64'), format: 'der', type: 'spki' }));
  }
  return m;
}

// ---------- verifier ----------

export interface VerifyOptions {
  tenantId: string;
  startSeq?: number; // default 1
  startPrevHash?: string; // hex, default genesis
  /** Expected last seq (e.g. from a signed manifest). Fewer rows => truncated. */
  expectedEndSeq?: number;
}

type Break = { firstBadSeq: number; kind: BreakKind; detail: string };

/**
 * Walk rows in the order given (normally ORDER BY seq, or file order for a pack), recompute every
 * hash, and check every checkpoint. Returns the earliest problem.
 *
 * Classification at the first anomaly (row r at position i, expected seq e, running prev p):
 *  - r.seq > e: reordered if a row with seq e appears later, else missing at e.
 *  - r.seq < e: inserted if that seq was already seen (duplicate), else reordered.
 *  - r.prev_hash != p: reordered if r.prev_hash is the stored hash of a later row;
 *    inserted if the next row links back to p (r is extra) or r.prev_hash names an earlier row;
 *    otherwise missing (r links to a row that is no longer there).
 *  - hash(p, r) != r.hash: modified at e.
 * Checkpoints: bad signature / unknown key / wrong tenant -> bad_checkpoint at cp.seq; a valid
 * checkpoint beyond the last row -> truncated; a valid checkpoint whose head disagrees with the
 * recomputed chain -> bad_checkpoint at cp.seq (this is how a fully re-hashed rewrite is caught:
 * it can only be localised to the first checkpoint at or after the rewrite).
 */
export function verifyChain(
  rows: ChainRow[],
  checkpoints: Checkpoint[],
  publicKeys: PublicKeyEntry[] | Map<string, KeyObject>,
  opts: VerifyOptions,
): VerifyResult {
  const keys = publicKeys instanceof Map ? publicKeys : publicKeyMap(publicKeys);
  const startSeq = opts.startSeq ?? 1;
  let prev = opts.startPrevHash ?? toHex(GENESIS);
  let expected = startSeq;
  const recomputed = new Map<number, string>(); // seq -> hash, only for verified-good prefix
  const seenSeq = new Set<number>();
  const hashToSeq = new Map<string, number>([[prev, startSeq - 1]]); // hashes of the good prefix
  let eventBreak: Break | null = null;

  const laterSeqs = new Map<number, number>(); // seq -> count among rows not yet processed
  for (const r of rows) laterSeqs.set(r.seq, (laterSeqs.get(r.seq) ?? 0) + 1);
  const laterHashes = new Map<string, number>();
  for (const r of rows) laterHashes.set(r.hash, (laterHashes.get(r.hash) ?? 0) + 1);
  const dec = (m: Map<string | number, number>, k: string | number) => {
    const n = (m.get(k) ?? 0) - 1;
    if (n <= 0) m.delete(k);
    else m.set(k, n);
  };

  let checked = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    dec(laterSeqs as Map<string | number, number>, r.seq);
    dec(laterHashes as Map<string | number, number>, r.hash);

    if (r.tenant_id !== opts.tenantId) {
      eventBreak = { firstBadSeq: r.seq, kind: 'inserted', detail: `row from another tenant at seq ${r.seq}` };
      break;
    }
    if (r.seq !== expected) {
      if (r.seq > expected) {
        eventBreak = laterSeqs.has(expected)
          ? { firstBadSeq: expected, kind: 'reordered', detail: `seq ${expected} appears after seq ${r.seq}` }
          : { firstBadSeq: expected, kind: 'missing', detail: `seq ${expected} is missing (next is ${r.seq})` };
      } else if (seenSeq.has(r.seq)) {
        eventBreak = { firstBadSeq: r.seq, kind: 'inserted', detail: `duplicate seq ${r.seq}` };
      } else {
        eventBreak = { firstBadSeq: r.seq, kind: 'reordered', detail: `seq ${r.seq} out of order` };
      }
      break;
    }
    if (r.prev_hash !== prev) {
      const next = rows[i + 1];
      if (laterHashes.has(r.prev_hash)) {
        eventBreak = { firstBadSeq: expected, kind: 'reordered', detail: `seq ${expected} links to a later row` };
      } else if (next && next.prev_hash === prev) {
        eventBreak = { firstBadSeq: expected, kind: 'inserted', detail: `row at seq ${expected} is not part of the chain` };
      } else if (hashToSeq.has(r.prev_hash)) {
        const s = hashToSeq.get(r.prev_hash)!;
        eventBreak = { firstBadSeq: s + 1, kind: 'inserted', detail: `rows after seq ${s} were inserted` };
      } else {
        eventBreak = { firstBadSeq: expected, kind: 'missing', detail: `seq ${expected} links to a row that is gone` };
      }
      break;
    }
    const h = toHex(eventHash(fromHex(prev), r));
    if (h !== r.hash) {
      eventBreak = { firstBadSeq: expected, kind: 'modified', detail: `hash mismatch at seq ${expected}` };
      break;
    }
    recomputed.set(r.seq, h);
    seenSeq.add(r.seq);
    hashToSeq.set(r.hash, r.seq);
    prev = h;
    expected++;
    checked++;
  }

  const lastGoodSeq = expected - 1;
  const lastRowSeq = rows.reduce((m, r) => (r.seq > m ? r.seq : m), startSeq - 1); // no spread: large chains

  let cpBreak: Break | null = null;
  const consider = (b: Break) => {
    if (!cpBreak || b.firstBadSeq < cpBreak.firstBadSeq) cpBreak = b;
  };
  let cpChecked = 0;
  for (const cp of checkpoints) {
    cpChecked++;
    if (cp.tenant_id !== opts.tenantId || !verifyCheckpointSignature(cp, keys)) {
      consider({ firstBadSeq: cp.seq, kind: 'bad_checkpoint', detail: `checkpoint at seq ${cp.seq} has an invalid signature` });
      continue;
    }
    if (cp.seq < startSeq) continue; // anchors outside this range are not ours to judge
    if (cp.seq > lastRowSeq) {
      consider({ firstBadSeq: lastRowSeq + 1, kind: 'truncated', detail: `signed checkpoint at seq ${cp.seq} but log ends at ${lastRowSeq}` });
      continue;
    }
    const h = recomputed.get(cp.seq);
    if (h === undefined) continue; // beyond the event break; the event break is earlier
    if (h !== cp.head_hash) {
      consider({ firstBadSeq: cp.seq, kind: 'bad_checkpoint', detail: `chain head at seq ${cp.seq} does not match its signed checkpoint` });
    }
  }
  if (!eventBreak && opts.expectedEndSeq !== undefined && lastGoodSeq < opts.expectedEndSeq) {
    eventBreak = { firstBadSeq: lastGoodSeq + 1, kind: 'truncated', detail: `expected events up to seq ${opts.expectedEndSeq}` };
  }
  if (!eventBreak && opts.expectedEndSeq !== undefined && lastGoodSeq > opts.expectedEndSeq) {
    eventBreak = { firstBadSeq: opts.expectedEndSeq + 1, kind: 'inserted', detail: `events beyond declared end seq ${opts.expectedEndSeq}` };
  }

  const pick = [eventBreak, cpBreak]
    .filter((b): b is Break => b !== null)
    .sort((a, b) => a.firstBadSeq - b.firstBadSeq)[0];
  if (pick) return { ok: false, ...pick, checked };
  return { ok: true, checked, headSeq: lastGoodSeq, headHash: prev, checkpointsChecked: cpChecked };
}
