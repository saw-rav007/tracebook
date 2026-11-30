import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  linkChain,
  loadSigningKey,
  signCheckpoint,
  verifyChain,
  eventHash,
  fromHex,
  toHex,
  type ChainContent,
  type ChainRow,
} from '@/lib/chain/core';

const T = 'tenant-a';
const newKey = () =>
  loadSigningKey(
    generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  );

function contents(n: number): ChainContent[] {
  return Array.from({ length: n }, (_, i) => ({
    tenant_id: T,
    seq: i + 1,
    decision_id: `d-${Math.floor(i / 5)}`,
    kind: 'input',
    system_id: 'northbeam',
    system_version: '1.0.0',
    actor: 'system',
    model: null,
    payload: { i, text: `event ${i}` },
    payload_sha256: '00'.repeat(32),
    occurred_at: new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(),
    idempotency_key: `k-${i}`,
  }));
}

const key = newKey();
const keys = [{ key_id: key.keyId, public_key_spki: key.publicKeySpki }];
const cpAt = (rows: ChainRow[], seq: number) =>
  signCheckpoint(key, { tenant_id: T, seq, head_hash: rows[seq - 1]!.hash, signed_at: '2026-11-01T01:00:00.000Z' });

describe('chain core', () => {
  const rows = linkChain(contents(20));
  const cps = [cpAt(rows, 10), cpAt(rows, 20)];

  it('verifies an intact chain', () => {
    const r = verifyChain(rows, cps, keys, { tenantId: T });
    expect(r).toMatchObject({ ok: true, checked: 20, headSeq: 20, checkpointsChecked: 2 });
  });

  it('hash covers every content field', () => {
    const base = contents(1)[0]!;
    const h0 = toHex(eventHash(new Uint8Array(32), base));
    const variants: Partial<ChainContent>[] = [
      { tenant_id: 'x' },
      { seq: 2 },
      { decision_id: 'x' },
      { kind: 'output' },
      { system_id: 'x' },
      { system_version: 'x' },
      { actor: 'x' },
      { model: { a: 1 } },
      { payload: { i: 0, text: 'x' } },
      { payload_sha256: '11'.repeat(32) },
      { occurred_at: '2026-01-01T00:00:00.000Z' },
      { idempotency_key: 'x' },
    ];
    for (const v of variants) expect(toHex(eventHash(new Uint8Array(32), { ...base, ...v }))).not.toBe(h0);
    expect(toHex(eventHash(fromHex('01'.repeat(32)), base))).not.toBe(h0);
  });

  it('detects modification at the right seq', () => {
    const t = rows.map((r) => ({ ...r }));
    t[6] = { ...t[6]!, payload: { i: 6, text: 'changed' } };
    expect(verifyChain(t, cps, keys, { tenantId: T })).toMatchObject({ ok: false, kind: 'modified', firstBadSeq: 7 });
  });

  it('detects deletion (gap) and deletion with renumbering', () => {
    const gap = rows.filter((r) => r.seq !== 5);
    expect(verifyChain(gap, cps, keys, { tenantId: T })).toMatchObject({ kind: 'missing', firstBadSeq: 5 });
    const renum = gap.map((r) => (r.seq > 5 ? { ...r, seq: r.seq - 1 } : r));
    expect(verifyChain(renum, cps, keys, { tenantId: T })).toMatchObject({ kind: 'missing', firstBadSeq: 5 });
  });

  it('detects an inserted, validly hashed row', () => {
    const forged = linkChain([{ ...contents(1)[0]!, seq: 8, payload: { forged: true } }], fromHex(rows[6]!.hash))[0]!;
    const t = [...rows.slice(0, 7), forged, ...rows.slice(7).map((r) => ({ ...r, seq: r.seq + 1 }))];
    expect(verifyChain(t, cps, keys, { tenantId: T })).toMatchObject({ kind: 'inserted', firstBadSeq: 8 });
  });

  it('detects reordering (swapped lines and swapped seqs)', () => {
    const lines = [...rows];
    [lines[3], lines[4]] = [lines[4]!, lines[3]!];
    expect(verifyChain(lines, cps, keys, { tenantId: T })).toMatchObject({ kind: 'reordered', firstBadSeq: 4 });
    const seqs = [...rows];
    seqs[3] = { ...rows[4]!, seq: 4 };
    seqs[4] = { ...rows[3]!, seq: 5 };
    expect(verifyChain(seqs, cps, keys, { tenantId: T })).toMatchObject({ kind: 'reordered', firstBadSeq: 4 });
  });

  it('detects tail truncation past a signed checkpoint', () => {
    expect(verifyChain(rows.slice(0, 15), cps, keys, { tenantId: T })).toMatchObject({
      kind: 'truncated',
      firstBadSeq: 16,
    });
  });

  it('detects a fully re-hashed rewrite at the next checkpoint', () => {
    const c = contents(20);
    c[12] = { ...c[12]!, payload: { rewritten: true } };
    const rewritten = linkChain(c);
    expect(verifyChain(rewritten, cps, keys, { tenantId: T })).toMatchObject({ kind: 'bad_checkpoint', firstBadSeq: 20 });
  });

  it('detects forged checkpoints: edited fields, attacker key, bad signature', () => {
    const edited = { ...cps[0]!, head_hash: rows[8]!.hash };
    expect(verifyChain(rows, [edited, cps[1]!], keys, { tenantId: T })).toMatchObject({ kind: 'bad_checkpoint', firstBadSeq: 10 });
    const evil = newKey();
    const forged = signCheckpoint(evil, { tenant_id: T, seq: 10, head_hash: rows[9]!.hash, signed_at: 'x' });
    expect(verifyChain(rows, [forged], keys, { tenantId: T })).toMatchObject({ kind: 'bad_checkpoint' });
    const spoofed = { ...forged, key_id: key.keyId };
    expect(verifyChain(rows, [spoofed], keys, { tenantId: T })).toMatchObject({ kind: 'bad_checkpoint' });
    // attacker adds their key to the key list under the real id: rejected, id != fingerprint
    const sneaky = [...keys, { key_id: key.keyId, public_key_spki: evil.publicKeySpki }];
    expect(verifyChain(rows, [spoofed], sneaky, { tenantId: T })).toMatchObject({ kind: 'bad_checkpoint' });
  });

  it('verifies a sub-range from a start prev hash and declared end', () => {
    const sub = rows.slice(5, 15);
    const opts = { tenantId: T, startSeq: 6, startPrevHash: rows[4]!.hash, expectedEndSeq: 15 };
    expect(verifyChain(sub, [cps[0]!], keys, opts)).toMatchObject({ ok: true, headSeq: 15 });
    expect(verifyChain(sub.slice(0, 9), [cps[0]!], keys, opts)).toMatchObject({ kind: 'truncated', firstBadSeq: 15 });
  });
});
