/**
 * Randomised tamper suite. Every case builds a fresh, valid chain with signed checkpoints,
 * applies one attack, and asks the verifier. Each attack declares the result an honest
 * verifier must give (kind + first bad seq); a case passes only if the attack is detected AND
 * the first bad seq matches.
 *
 * Attacks model someone with raw write access to the stored rows or the exported file (i.e. the
 * DB triggers were bypassed). They do NOT hold the signing key unless stated.
 *
 * Out of scope, by construction (and documented): rewriting or truncating events newer than the
 * latest checkpoint while also deleting nothing signed. That window is closed operationally by
 * checkpointing every N events / hourly / on every export.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  fromHex,
  linkChain,
  loadSigningKey,
  signCheckpoint,
  toHex,
  verifyChain,
  EVENT_KINDS,
  type BreakKind,
  type ChainContent,
  type ChainRow,
  type Checkpoint,
  type PublicKeyEntry,
  type SigningKey,
} from './core';

export const ATTACKS = [
  'modify_payload',
  'modify_field',
  'modify_hash',
  'delete_gap',
  'delete_renumber',
  'insert_forged',
  'insert_duplicate',
  'reorder_lines',
  'reorder_renumber',
  'truncate_tail',
  'rewrite_rehash',
  'forge_checkpoint_fields',
  'forge_checkpoint_attacker_key',
  'forge_checkpoint_spoofed_key_id',
  'forge_checkpoint_signature_bytes',
  'rewrite_and_resign',
  'rewrite_after_sealed_export',
] as const;
export type Attack = (typeof ATTACKS)[number];
export const CHECKPOINT_FORGERY: ReadonlySet<Attack> = new Set([
  'forge_checkpoint_fields',
  'forge_checkpoint_attacker_key',
  'forge_checkpoint_spoofed_key_id',
  'forge_checkpoint_signature_bytes',
  'rewrite_and_resign',
]);

/** mulberry32: small, seedable, good enough for test-case generation. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)); // inclusive
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
  return { next, int, pick };
}
type Rng = ReturnType<typeof rng>;

const TENANT = 'tamper-tenant';
const freshKey = (): SigningKey =>
  loadSigningKey(generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'));

function makeContents(r: Rng, n: number): ChainContent[] {
  const t0 = Date.UTC(2026, 10, 1);
  return Array.from({ length: n }, (_, i) => ({
    tenant_id: TENANT,
    seq: i + 1,
    decision_id: `dec-${Math.floor(i / 6)}`,
    kind: r.pick(EVENT_KINDS),
    system_id: 'northbeam-ap-intake',
    system_version: '1.4.0',
    actor: r.pick(['system', 'reviewer:rv-07', 'user:applicant']),
    model: r.next() < 0.5 ? null : { provider: 'mock', name: 'northbeam-extractor', version: '3', params: { temperature: 0 } },
    payload: { step: i, score: Math.round(r.next() * 1000) / 10, note: `synthetic ${r.int(0, 1e6)}` },
    payload_sha256: toHex(randomBytes(32)),
    occurred_at: new Date(t0 + i * 1000 + r.int(0, 999)).toISOString(),
    idempotency_key: `dec-${Math.floor(i / 6)}:${i}`,
  }));
}

interface Fixture {
  contents: ChainContent[];
  rows: ChainRow[];
  checkpoints: Checkpoint[];
  key: SigningKey;
}

function fixture(r: Rng, key: SigningKey): Fixture {
  const n = r.int(30, 120);
  const contents = makeContents(r, n);
  const rows = linkChain(contents);
  const checkpoints: Checkpoint[] = [];
  let s = r.int(5, 20);
  while (s <= n) {
    checkpoints.push(sign(key, rows, s));
    s += r.int(8, 25);
  }
  // Like the real writer, the head is checkpointed most of the time.
  if (checkpoints.at(-1)?.seq !== n && r.next() < 0.6) checkpoints.push(sign(key, rows, n));
  return { contents, rows, checkpoints, key };
}

const sign = (key: SigningKey, rows: ChainRow[], seq: number, signedAt = `2026-11-01T0${seq % 10}:00:00.000Z`) =>
  signCheckpoint(key, { tenant_id: TENANT, seq, head_hash: rows[seq - 1]!.hash, signed_at: signedAt });

export interface TamperCase {
  id: number;
  attack: Attack;
  expected: { kind: BreakKind; firstBadSeq: number };
  rows: ChainRow[];
  checkpoints: Checkpoint[];
}

const clone = (rows: ChainRow[]) => rows.map((x) => ({ ...x }));
const flipHex = (h: string, r: Rng) => {
  const i = r.int(0, h.length - 1);
  const c = h[i] === '0' ? '1' : '0';
  return h.slice(0, i) + c + h.slice(i + 1);
};

/** Returns null when the drawn parameters can't express this attack (caller redraws). */
function applyAttack(attack: Attack, f: Fixture, r: Rng): Omit<TamperCase, 'id'> | null {
  const n = f.rows.length;
  const cps = f.checkpoints.map((c) => ({ ...c }));
  const lastCp = cps.at(-1)?.seq ?? 0;
  const firstCpAtOrAfter = (k: number) => cps.find((c) => c.seq >= k)?.seq;
  const done = (rows: ChainRow[], checkpoints: Checkpoint[], kind: BreakKind, firstBadSeq: number) => ({
    attack,
    rows,
    checkpoints,
    expected: { kind, firstBadSeq },
  });

  switch (attack) {
    case 'modify_payload': {
      const k = r.int(1, n);
      const rows = clone(f.rows);
      rows[k - 1]!.payload = { ...(rows[k - 1]!.payload as object), score: 100.1 + r.int(0, 50) };
      return done(rows, cps, 'modified', k);
    }
    case 'modify_field': {
      const k = r.int(1, n);
      const rows = clone(f.rows);
      const row = rows[k - 1]!;
      const field = r.pick(['actor', 'kind', 'occurred_at', 'model', 'decision_id', 'payload_sha256', 'system_version'] as const);
      if (field === 'actor') row.actor = row.actor === 'system' ? 'reviewer:rv-99' : 'system';
      if (field === 'kind') row.kind = row.kind === 'output' ? 'human_review' : 'output';
      if (field === 'occurred_at') row.occurred_at = new Date(Date.parse(row.occurred_at) - 86_400_000).toISOString();
      if (field === 'model') row.model = row.model === null ? { provider: 'mock', name: 'other' } : null;
      if (field === 'decision_id') row.decision_id = row.decision_id + 'x';
      if (field === 'payload_sha256') row.payload_sha256 = flipHex(row.payload_sha256, r);
      if (field === 'system_version') row.system_version = '9.9.9';
      return done(rows, cps, 'modified', k);
    }
    case 'modify_hash': {
      const k = r.int(1, n);
      const rows = clone(f.rows);
      rows[k - 1]!.hash = flipHex(rows[k - 1]!.hash, r);
      return done(rows, cps, 'modified', k);
    }
    case 'delete_gap': {
      const k = r.int(1, n - 1);
      return done(f.rows.filter((x) => x.seq !== k), cps, 'missing', k);
    }
    case 'delete_renumber': {
      const k = r.int(1, n - 1);
      const rows = f.rows.filter((x) => x.seq !== k).map((x) => (x.seq > k ? { ...x, seq: x.seq - 1 } : { ...x }));
      return done(rows, cps, 'missing', k);
    }
    case 'insert_forged': {
      const k = r.int(1, n);
      const prev = k === 1 ? new Uint8Array(32) : fromHex(f.rows[k - 2]!.hash);
      const forged = linkChain([{ ...f.contents[k - 1]!, seq: k, payload: { forged: true, step: k } }], prev)[0]!;
      const rows = [...clone(f.rows.slice(0, k - 1)), forged, ...f.rows.slice(k - 1).map((x) => ({ ...x, seq: x.seq + 1 }))];
      return done(rows, cps, 'inserted', k);
    }
    case 'insert_duplicate': {
      const k = r.int(1, n);
      const rows = clone(f.rows);
      rows.splice(k, 0, { ...f.rows[k - 1]! });
      return done(rows, cps, 'inserted', k);
    }
    case 'reorder_lines': {
      const i = r.int(1, n - 1);
      const j = r.int(i + 1, Math.min(n, i + 10));
      const rows = clone(f.rows);
      [rows[i - 1], rows[j - 1]] = [rows[j - 1]!, rows[i - 1]!];
      return done(rows, cps, 'reordered', i);
    }
    case 'reorder_renumber': {
      const i = r.int(1, n - 1);
      const j = r.int(i + 1, Math.min(n, i + 10));
      const rows = clone(f.rows);
      rows[i - 1] = { ...f.rows[j - 1]!, seq: i };
      rows[j - 1] = { ...f.rows[i - 1]!, seq: j };
      return done(rows, cps, 'reordered', i);
    }
    case 'truncate_tail': {
      if (!lastCp) return null;
      const t = r.int(Math.max(0, lastCp - 30), lastCp - 1); // keep rows 1..t; a signed cp covers t+1
      return done(clone(f.rows.slice(0, t)), cps, 'truncated', t + 1);
    }
    case 'rewrite_rehash': {
      if (!lastCp) return null;
      const k = r.int(1, lastCp);
      const contents = f.contents.map((c) => ({ ...c }));
      contents[k - 1] = { ...contents[k - 1]!, payload: { rewritten: true, step: k } };
      return done(linkChain(contents), cps, 'bad_checkpoint', firstCpAtOrAfter(k)!);
    }
    case 'forge_checkpoint_fields': {
      if (!cps.length) return null;
      const c = r.pick(cps);
      const field = r.pick(['head_hash', 'seq', 'signed_at'] as const);
      if (field === 'head_hash') c.head_hash = flipHex(c.head_hash, r);
      if (field === 'seq') c.seq = Math.max(1, c.seq + r.pick([-3, -1, 1, 2, 7]));
      if (field === 'signed_at') c.signed_at = '2027-01-01T00:00:00.000Z';
      // the verifier reports the seq the forged checkpoint claims, unless an earlier one is bad
      return done(clone(f.rows), cps, 'bad_checkpoint', c.seq);
    }
    case 'forge_checkpoint_attacker_key': {
      if (!cps.length) return null;
      const idx = r.int(0, cps.length - 1);
      const seq = cps[idx]!.seq;
      cps[idx] = sign(freshKey(), f.rows, seq);
      return done(clone(f.rows), cps, 'bad_checkpoint', seq);
    }
    case 'forge_checkpoint_spoofed_key_id': {
      if (!cps.length) return null;
      const idx = r.int(0, cps.length - 1);
      const seq = cps[idx]!.seq;
      cps[idx] = { ...sign(freshKey(), f.rows, seq), key_id: f.key.keyId };
      return done(clone(f.rows), cps, 'bad_checkpoint', seq);
    }
    case 'forge_checkpoint_signature_bytes': {
      if (!cps.length) return null;
      const c = r.pick(cps);
      const sig = Buffer.from(c.signature, 'base64');
      sig[r.int(0, sig.length - 1)]! ^= 1 << r.int(0, 7);
      c.signature = sig.toString('base64');
      return done(clone(f.rows), cps, 'bad_checkpoint', c.seq);
    }
    case 'rewrite_after_sealed_export': {
      // An export sealed the head (seq n) BEFORE the attacker rewrote events newer than the last
      // periodic checkpoint. The previously exported signed head is what catches it.
      const sealed = lastCp === n ? cps : [...cps, sign(f.key, f.rows, n)];
      const k = r.int(Math.min(n, lastCp + 1), n);
      const contents = f.contents.map((c) => ({ ...c }));
      contents[k - 1] = { ...contents[k - 1]!, payload: { rewritten_after_export: true, step: k } };
      return done(linkChain(contents), sealed, 'bad_checkpoint', sealed.find((c) => c.seq >= k)!.seq);
    }
    case 'rewrite_and_resign': {
      if (!lastCp) return null;
      const k = r.int(1, lastCp);
      const contents = f.contents.map((c) => ({ ...c }));
      contents[k - 1] = { ...contents[k - 1]!, actor: 'reviewer:rv-forged' };
      const rows = linkChain(contents);
      const evil = freshKey();
      const spoof = r.next() < 0.5;
      const forged = cps.map((c) => {
        const s = sign(evil, rows, c.seq, c.signed_at);
        return spoof ? { ...s, key_id: f.key.keyId } : s;
      });
      return done(rows, forged, 'bad_checkpoint', cps[0]!.seq);
    }
  }
}

export interface CaseResult {
  id: number;
  attack: Attack;
  expected: { kind: BreakKind; firstBadSeq: number };
  got: { ok: boolean; kind?: BreakKind; firstBadSeq?: number };
  detected: boolean;
  seqCorrect: boolean;
  kindCorrect: boolean;
}

/**
 * Known limit, reported separately and never counted as detected or failed: an owner-level
 * attacker rewrites events newer than the latest signed checkpoint BEFORE any signed head covers
 * them (then an export would sign the forged head). Only a signed head taken earlier and held
 * outside the database could catch it. Expected result: undetected.
 */
function unsealedTailRewrite(f: Fixture, r: Rng): { rows: ChainRow[]; checkpoints: Checkpoint[] } | null {
  const n = f.rows.length;
  const lastCp = f.checkpoints.at(-1)?.seq ?? 0;
  if (lastCp >= n) return null;
  const k = r.int(lastCp + 1, n);
  const contents = f.contents.map((c) => ({ ...c }));
  contents[k - 1] = { ...contents[k - 1]!, payload: { rewritten_before_seal: true, step: k } };
  const rows = linkChain(contents);
  return { rows, checkpoints: [...f.checkpoints, sign(f.key, rows, n)] }; // the export seals the forged head
}

export interface SuiteSummary {
  seed: number;
  cases: number;
  detected: number;
  seqCorrect: number;
  kindCorrect: number;
  checkpointForgeryCases: number;
  checkpointForgeryDetected: number;
  truncationCases: number;
  truncationDetected: number;
  controlCases: number;
  controlFalsePositives: number;
  /** Known-limit cases (unsealed tail rewritten, then exported). Not part of cases/detected. */
  undetectableWindowCases: number;
  undetectableWindowUndetected: number;
  byAttack: Record<string, { cases: number; detected: number; seqCorrect: number }>;
  failures: CaseResult[];
  ms: number;
}

/** A verifier with verifyChain's contract; lets the suite also run against the standalone verify.mjs. */
export type Verifier = (rows: ChainRow[], cps: Checkpoint[], pub: PublicKeyEntry[], opts: { tenantId: string }) => { ok: boolean; kind?: string; firstBadSeq?: number };

export function runTamperSuite(opts: { cases: number; seed: number; verifier?: Verifier }): SuiteSummary {
  const verifier: Verifier = opts.verifier ?? verifyChain;
  const t0 = performance.now();
  const r = rng(opts.seed);
  const key = freshKey();
  const pub = [{ key_id: key.keyId, public_key_spki: key.publicKeySpki }];
  const results: CaseResult[] = [];
  let controlCases = 0;
  let controlFalsePositives = 0;
  let windowCases = 0;
  let windowUndetected = 0;

  for (let id = 1; results.length < opts.cases; id++) {
    const f = fixture(r, key);
    // Every 10th fixture is also checked untouched: a verifier that always says "broken" fails here.
    if (id % 10 === 0) {
      controlCases++;
      if (!verifier(f.rows, f.checkpoints, pub, { tenantId: TENANT }).ok) controlFalsePositives++;
    }
    if (id % ATTACKS.length === 0) {
      const w = unsealedTailRewrite(f, r);
      if (w) {
        windowCases++;
        if (verifier(w.rows, w.checkpoints, pub, { tenantId: TENANT }).ok) windowUndetected++;
      }
    }
    const attack = ATTACKS[(id - 1) % ATTACKS.length]!; // balanced coverage
    const c = applyAttack(attack, f, r);
    if (!c) continue;
    const v = verifier(c.rows, c.checkpoints, pub, { tenantId: TENANT });
    const got = v.ok ? { ok: true } : { ok: false, kind: v.kind as BreakKind, firstBadSeq: v.firstBadSeq };
    results.push({
      id,
      attack,
      expected: c.expected,
      got,
      detected: !v.ok,
      seqCorrect: !v.ok && v.firstBadSeq === c.expected.firstBadSeq,
      kindCorrect: !v.ok && v.kind === c.expected.kind,
    });
  }

  const byAttack: SuiteSummary['byAttack'] = {};
  for (const x of results) {
    const b = (byAttack[x.attack] ??= { cases: 0, detected: 0, seqCorrect: 0 });
    b.cases++;
    if (x.detected) b.detected++;
    if (x.seqCorrect) b.seqCorrect++;
  }
  const cf = results.filter((x) => CHECKPOINT_FORGERY.has(x.attack));
  const tr = results.filter((x) => x.attack === 'truncate_tail');
  return {
    seed: opts.seed,
    cases: results.length,
    detected: results.filter((x) => x.detected).length,
    seqCorrect: results.filter((x) => x.seqCorrect).length,
    kindCorrect: results.filter((x) => x.kindCorrect).length,
    checkpointForgeryCases: cf.length,
    checkpointForgeryDetected: cf.filter((x) => x.detected).length,
    truncationCases: tr.length,
    truncationDetected: tr.filter((x) => x.detected).length,
    controlCases,
    controlFalsePositives,
    undetectableWindowCases: windowCases,
    undetectableWindowUndetected: windowUndetected,
    byAttack,
    failures: results.filter((x) => !x.detected || !x.seqCorrect || !x.kindCorrect).slice(0, 20),
    ms: Math.round(performance.now() - t0),
  };
}
