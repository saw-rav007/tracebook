#!/usr/bin/env node
// TraceBook evidence pack verifier. Standalone: Node >= 18, no dependencies, no network.
//
//   node verify.mjs pack.zip [--expect-key tb-xxxxxxxxxxxxxxxx] [--json]
//
// Exit 0 = the pack is intact and the decision log inside it is an unbroken, signed chain.
// Exit 1 = something was changed (the report says what and, for the log, the first bad seq).
// Exit 2 = usage error.
//
// What is checked, in order:
//  1. The zip is byte-for-byte the canonical (stored, fixed-metadata) zip of its own entries,
//     so any change anywhere in the file, including zip headers, fails.
//  2. manifest.json is signed (Ed25519 over RFC 8785 canonical JSON) by a key in
//     public-keys.json whose id is the fingerprint of that key. With --expect-key, it must be
//     that key: pin the fingerprint you obtained from the operator out of band, otherwise a
//     forger could re-sign everything with a key of their own.
//  3. Every file's SHA-256 and size match the manifest; there are no extra or missing files.
//  4. events.jsonl: every line is canonical JSON; the hash chain recomputes from the
//     manifest's start_prev_hash; seq numbers are contiguous and match the declared range.
//  5. Every checkpoint in checkpoints.json has a valid signature and matches the chain.
//
// Not legal advice: a passing pack shows the log was not altered after signing; it does not by
// itself show that a system complies with any law.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PACK_FORMAT = 'tracebook-evidence-pack/1';
export const PACK_FILES = ['MAPPING.md', 'events.jsonl', 'checkpoints.json', 'public-keys.json', 'verify.mjs'];

// ---------------- RFC 8785 canonical JSON (same algorithm as src/lib/canonical.ts) ----------------
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export function canonicalize(value) {
  const out = [];
  const seen = new Set();
  const str = (s) => {
    if (LONE_SURROGATE.test(s)) throw new Error('lone surrogate');
    return JSON.stringify(s);
  };
  const walk = (v) => {
    if (v === null) return void out.push('null');
    if (typeof v === 'boolean') return void out.push(v ? 'true' : 'false');
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('non-finite number');
      return void out.push(Object.is(v, -0) ? '0' : String(v));
    }
    if (typeof v === 'string') return void out.push(str(v));
    if (typeof v !== 'object') throw new Error('unsupported type ' + typeof v);
    if (seen.has(v)) throw new Error('cycle');
    seen.add(v);
    if (Array.isArray(v)) {
      out.push('[');
      for (let i = 0; i < v.length; i++) {
        if (!(i in v)) throw new Error('sparse array');
        if (i) out.push(',');
        walk(v[i]);
      }
      out.push(']');
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new Error('non-plain object');
      const keys = Object.keys(v).sort();
      out.push('{');
      keys.forEach((k, i) => {
        if (i) out.push(',');
        out.push(str(k), ':');
        walk(v[k]);
      });
      out.push('}');
    }
    seen.delete(v);
  };
  walk(value);
  return out.join('');
}
const utf8 = (s) => Buffer.from(s, 'utf8');
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

// ---------------- canonical stored zip (writer + strict reader) ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const DOS_TIME = 0; // 00:00:00
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const FLAG_UTF8 = 0x0800;

/** entries: [{ name, data: Buffer }] in order. Deterministic: same entries => same bytes. */
export function zipStore(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const n = utf8(name);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(FLAG_UTF8, 6);
    lh.writeUInt16LE(0, 8); // stored
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(FLAG_UTF8, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(DOS_TIME, 12);
    ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    centrals.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Reads entries via the central directory, then insists the file is exactly zipStore(entries). */
export function unzipCanonical(buf) {
  if (buf.length < 22) throw new Error('not a zip file');
  const eocd = buf.length - 22;
  if (buf.readUInt32LE(eocd) !== 0x06054b50) throw new Error('zip end record not found (file modified or truncated?)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let p = buf.readUInt32LE(eocd + 16);
  if (p + cdSize !== eocd) throw new Error('zip central directory is inconsistent');
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip central directory is corrupt');
    const size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    if (off + 30 > buf.length) throw new Error('zip entry offset out of range');
    const lnlen = buf.readUInt16LE(off + 26);
    const lxlen = buf.readUInt16LE(off + 28);
    const start = off + 30 + lnlen + lxlen;
    if (start + size > buf.length) throw new Error('zip entry data out of range');
    entries.push({ name, data: Buffer.from(buf.subarray(start, start + size)) });
    p += 46 + nlen + xlen + clen;
  }
  if (!zipStore(entries).equals(buf)) {
    throw new Error('zip container differs from its canonical form: the file was modified after export');
  }
  return entries;
}

// ---------------- hash chain + checkpoints (same rules as src/lib/chain/core.ts) ----------------
const GENESIS_HEX = '00'.repeat(32);
const CONTENT_FIELDS = [
  'tenant_id', 'seq', 'decision_id', 'kind', 'system_id', 'system_version', 'actor', 'model',
  'payload', 'payload_sha256', 'occurred_at', 'idempotency_key',
];
const contentOf = (row) => Object.fromEntries(CONTENT_FIELDS.map((k) => [k, row[k]]));
export function eventHashHex(prevHex, row) {
  if (!/^[0-9a-f]{64}$/.test(prevHex)) throw new Error('bad prev hash');
  return createHash('sha256').update(Buffer.from(prevHex, 'hex')).update(utf8(canonicalize(contentOf(row)))).digest('hex');
}
export const keyIdFor = (spkiB64) => 'tb-' + sha256hex(Buffer.from(spkiB64, 'base64')).slice(0, 16);

export function publicKeyMap(entries) {
  const m = new Map();
  for (const e of entries || []) {
    if (typeof e?.key_id !== 'string' || typeof e?.public_key_spki !== 'string') continue;
    if (keyIdFor(e.public_key_spki) !== e.key_id) continue;
    try {
      const k = createPublicKey({ key: Buffer.from(e.public_key_spki, 'base64'), format: 'der', type: 'spki' });
      if (k.asymmetricKeyType === 'ed25519') m.set(e.key_id, k);
    } catch {
      /* unusable key entry: ignored, so anything it "signed" fails */
    }
  }
  return m;
}

function edOk(keys, keyId, message, sigB64) {
  const k = keys.get(keyId);
  if (!k || typeof sigB64 !== 'string') return false;
  try {
    return edVerify(null, message, k, Buffer.from(sigB64, 'base64'));
  } catch {
    return false;
  }
}
const checkpointMessage = (cp) =>
  utf8(canonicalize({ tenant_id: cp.tenant_id, seq: cp.seq, head_hash_hex: cp.head_hash, signed_at: cp.signed_at, key_id: cp.key_id }));

/** Same contract and classification as verifyChain in src/lib/chain/core.ts. */
export function verifyChain(rows, checkpoints, keys, opts) {
  const startSeq = opts.startSeq ?? 1;
  let prev = opts.startPrevHash ?? GENESIS_HEX;
  let expected = startSeq;
  const recomputed = new Map();
  const seenSeq = new Set();
  const hashToSeq = new Map([[prev, startSeq - 1]]);
  const laterSeqs = new Map();
  const laterHashes = new Map();
  for (const r of rows) {
    laterSeqs.set(r.seq, (laterSeqs.get(r.seq) ?? 0) + 1);
    laterHashes.set(r.hash, (laterHashes.get(r.hash) ?? 0) + 1);
  }
  const dec = (m, k) => {
    const n = (m.get(k) ?? 0) - 1;
    if (n <= 0) m.delete(k);
    else m.set(k, n);
  };
  let eventBreak = null;
  let checked = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    dec(laterSeqs, r.seq);
    dec(laterHashes, r.hash);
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
        const s = hashToSeq.get(r.prev_hash);
        eventBreak = { firstBadSeq: s + 1, kind: 'inserted', detail: `rows after seq ${s} were inserted` };
      } else {
        eventBreak = { firstBadSeq: expected, kind: 'missing', detail: `seq ${expected} links to a row that is gone` };
      }
      break;
    }
    let h;
    try {
      h = eventHashHex(prev, r);
    } catch (e) {
      eventBreak = { firstBadSeq: expected, kind: 'modified', detail: `seq ${expected} is not valid event data (${e.message})` };
      break;
    }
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
  let cpBreak = null;
  const consider = (b) => {
    if (!cpBreak || b.firstBadSeq < cpBreak.firstBadSeq) cpBreak = b;
  };
  let cpChecked = 0;
  for (const cp of checkpoints) {
    cpChecked++;
    if (cp.tenant_id !== opts.tenantId || !edOk(keys, cp.key_id, checkpointMessage(cp), cp.signature)) {
      consider({ firstBadSeq: cp.seq, kind: 'bad_checkpoint', detail: `checkpoint at seq ${cp.seq} has an invalid signature` });
      continue;
    }
    if (cp.seq < startSeq) continue;
    if (cp.seq > lastRowSeq) {
      consider({ firstBadSeq: lastRowSeq + 1, kind: 'truncated', detail: `signed checkpoint at seq ${cp.seq} but log ends at ${lastRowSeq}` });
      continue;
    }
    const h = recomputed.get(cp.seq);
    if (h === undefined) continue;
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
  const pick = [eventBreak, cpBreak].filter(Boolean).sort((a, b) => a.firstBadSeq - b.firstBadSeq)[0];
  if (pick) return { ok: false, ...pick, checked };
  return { ok: true, checked, headSeq: lastGoodSeq, headHash: prev, checkpointsChecked: cpChecked };
}

// ---------------- pack verification ----------------
export const manifestMessage = (manifest) => {
  const rest = { ...manifest };
  delete rest.signature;
  return utf8(canonicalize(rest));
};

/** Verifies a pack given its zip bytes. Never throws; returns { ok, steps, error?, chain? }. */
export function verifyPackBytes(buf, { expectKey } = {}) {
  const steps = [];
  const fail = (step, error, extra = {}) => ({ ok: false, steps, failedStep: step, error, ...extra });
  let files;
  try {
    const entries = unzipCanonical(buf);
    files = new Map();
    for (const e of entries) {
      if (files.has(e.name)) return fail('container', `duplicate entry ${e.name}`);
      files.set(e.name, e.data);
    }
    steps.push('container: canonical zip, ' + entries.length + ' entries');
  } catch (e) {
    return fail('container', e.message);
  }

  let manifest, keysList, keys;
  try {
    const raw = files.get('manifest.json');
    if (!raw) return fail('manifest', 'manifest.json missing');
    manifest = JSON.parse(raw.toString('utf8'));
    if (manifest.format !== PACK_FORMAT) return fail('manifest', `unknown format ${manifest.format}`);
    keysList = JSON.parse((files.get('public-keys.json') ?? Buffer.from('[]')).toString('utf8'));
    keys = publicKeyMap(keysList);
    const sig = manifest.signature;
    if (!sig || sig.alg !== 'Ed25519') return fail('manifest', 'manifest is not signed');
    if (expectKey && sig.key_id !== expectKey) return fail('manifest', `signed by ${sig.key_id}, expected ${expectKey}`);
    if (!edOk(keys, sig.key_id, manifestMessage(manifest), sig.value)) return fail('manifest', 'manifest signature is invalid');
    steps.push(`manifest: signature valid (key ${sig.key_id}${expectKey ? ', pinned' : ', NOT pinned: pass --expect-key to pin'})`);
  } catch (e) {
    return fail('manifest', 'manifest unreadable: ' + e.message);
  }

  const listed = new Map((manifest.files ?? []).map((f) => [f.name, f]));
  for (const name of PACK_FILES) if (!listed.has(name)) return fail('files', `manifest does not list ${name}`);
  for (const name of files.keys()) if (name !== 'manifest.json' && !listed.has(name)) return fail('files', `unexpected file ${name}`);
  for (const [name, f] of listed) {
    const data = files.get(name);
    if (!data) return fail('files', `${name} missing`);
    if (data.length !== f.bytes || sha256hex(data) !== f.sha256) return fail('files', `${name} does not match its manifest hash`);
  }
  steps.push(`files: ${listed.size} files match their SHA-256`);

  let rows, checkpoints;
  try {
    const text = files.get('events.jsonl').toString('utf8');
    const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
    rows = lines.map((line, i) => {
      const obj = JSON.parse(line);
      if (canonicalize(obj) !== line) throw new Error(`events.jsonl line ${i + 1} is not canonical JSON`);
      return obj;
    });
    checkpoints = JSON.parse(files.get('checkpoints.json').toString('utf8'));
    if (!Array.isArray(checkpoints)) throw new Error('checkpoints.json is not an array');
  } catch (e) {
    return fail('events', e.message);
  }
  if (rows.length !== manifest.counts?.events) return fail('events', `manifest says ${manifest.counts?.events} events, file has ${rows.length}`);

  const chain = verifyChain(rows, checkpoints, keys, {
    tenantId: manifest.tenant_id,
    startSeq: manifest.range.from_seq,
    startPrevHash: manifest.start_prev_hash,
    expectedEndSeq: manifest.range.to_seq,
  });
  if (!chain.ok) return fail('chain', `${chain.kind} at seq ${chain.firstBadSeq}: ${chain.detail}`, { chain });
  if (rows.length && chain.headHash !== manifest.end_hash) return fail('chain', 'chain end hash differs from manifest', { chain });
  steps.push(`chain: ${chain.checked} events, seq ${manifest.range.from_seq}..${manifest.range.to_seq}, unbroken`);
  steps.push(`checkpoints: ${chain.checkpointsChecked} signed checkpoints valid`);
  return { ok: true, steps, chain, keyId: manifest.signature.key_id, manifest: { tenant_id: manifest.tenant_id, range: manifest.range } };
}

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');
  const ki = args.indexOf('--expect-key');
  const expectKey = ki >= 0 ? args[ki + 1] : undefined;
  const file = args.find((a, i) => !a.startsWith('--') && (ki < 0 || i !== ki + 1));
  if (!file || (ki >= 0 && !expectKey)) {
    console.error('usage: node verify.mjs pack.zip [--expect-key tb-xxxxxxxxxxxxxxxx] [--json]');
    return 2;
  }
  let buf;
  try {
    buf = readFileSync(file);
  } catch (e) {
    console.error(`cannot read ${file}: ${e.message}`);
    return 2;
  }
  const r = verifyPackBytes(buf, { expectKey });
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    for (const s of r.steps) console.log('  ok  ' + s);
    if (r.ok) console.log(`PASS  evidence pack intact (tenant ${r.manifest.tenant_id}, seq ${r.manifest.range.from_seq}..${r.manifest.range.to_seq})`);
    else console.log(`FAIL  [${r.failedStep}] ${r.error}`);
  }
  return r.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv);
}
