import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { canonicalize as canonicalTs } from '@/lib/canonical';
import { EVENT_KINDS, type SigningKey } from '@/lib/chain/core';
import { appendEvents } from '@/lib/chain/store';
import { runTamperSuite } from '@/lib/chain/tamper';
import { buildEvidencePack } from '@/lib/export/pack';
import {
  canonicalize as canonicalJs,
  manifestMessage,
  publicKeyMap,
  unzipCanonical,
  verifyChain as verifyChainJs,
  verifyPackBytes,
  zipStore,
} from '@/lib/export/verify.mjs';
import { ephemeralKey, freshDb, prepared, TEST_TENANT as T } from './helpers';

let zip: Buffer;
let key: SigningKey;

beforeAll(async () => {
  const f = await freshDb();
  key = f.key;
  const policy = { everyEvents: 40, maxAgeMs: 3_600_000 };
  for (let b = 0; b < 6; b++) {
    await appendEvents(
      f.db,
      T,
      Array.from({ length: 25 }, (_, i) =>
        prepared({ kind: EVENT_KINDS[(b * 25 + i) % EVENT_KINDS.length]!, payload: { b, i, text: `synthetic ${b}.${i}` } }),
      ),
      { key, policy },
    );
  }
  zip = (await buildEvidencePack(f.db, T, { key })).zip;
}, 60_000);

const flip = (buf: Buffer, at: number, xor = 0x01) => {
  const c = Buffer.from(buf);
  c[at]! ^= xor;
  return c;
};

describe('A4: evidence pack', () => {
  it('verifies, pinned to the signing key', () => {
    const r = verifyPackBytes(zip, { expectKey: key.keyId });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.steps.join('\n')).toMatch(/150 events/);
  });

  it('contains the documented files and a head checkpoint', () => {
    const names = unzipCanonical(zip).map((e) => e.name);
    expect(names).toEqual(['MAPPING.md', 'events.jsonl', 'checkpoints.json', 'public-keys.json', 'verify.mjs', 'manifest.json']);
    const cps = JSON.parse(unzipCanonical(zip).find((e) => e.name === 'checkpoints.json')!.data.toString());
    expect(cps.at(-1).seq).toBe(150); // export sealed the head
    const mapping = unzipCanonical(zip).find((e) => e.name === 'MAPPING.md')!.data.toString();
    expect(mapping).toMatch(/Not legal advice/);
    expect(mapping).toMatch(/Art\. 12/);
    expect(mapping).toMatch(/Art\. 26\(6\)/);
    expect(mapping).toMatch(/Art\. 50/);
  });

  it('fails on a 1-byte change anywhere: every header byte plus 600 random positions', () => {
    const positions = new Set<number>();
    for (let i = 0; i < 120; i++) positions.add(i); // first local header + start of MAPPING.md
    for (let i = zip.length - 400; i < zip.length; i++) positions.add(i); // central directory + end record
    let seed = 7;
    while (positions.size < 520 + 600) {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      positions.add(seed % zip.length);
    }
    const survived: number[] = [];
    for (const p of positions) {
      for (const xor of [0x01, 0x80]) if (verifyPackBytes(flip(zip, p, xor)).ok) survived.push(p);
    }
    expect(survived).toEqual([]);
  });

  it('fails when bytes are appended or the file is truncated', () => {
    expect(verifyPackBytes(Buffer.concat([zip, Buffer.from([0])])).ok).toBe(false);
    expect(verifyPackBytes(zip.subarray(0, zip.length - 1)).ok).toBe(false);
  });

  it('fails when an event is edited and the pack is rebuilt consistently but not re-signed', () => {
    const entries = unzipCanonical(zip);
    const ev = entries.find((e) => e.name === 'events.jsonl')!;
    ev.data = Buffer.from(ev.data.toString().replace('synthetic 3.4', 'synthetic 9.9'));
    const r = verifyPackBytes(zipStore(entries));
    expect(r).toMatchObject({ ok: false, failedStep: 'files' });
  });

  it('an attacker who re-signs with their own key is rejected when the key is pinned', () => {
    const evil = ephemeralKey();
    const entries = unzipCanonical(zip);
    const get = (n: string) => entries.find((e) => e.name === n)!;
    const keys = JSON.parse(get('public-keys.json').data.toString());
    get('public-keys.json').data = Buffer.from(JSON.stringify([...keys, { key_id: evil.keyId, public_key_spki: evil.publicKeySpki }]));
    const manifest = JSON.parse(get('manifest.json').data.toString());
    manifest.files = manifest.files.map((f: { name: string }) => {
      const d = get(f.name).data;
      return { ...f, bytes: d.length, sha256: createHash('sha256').update(d).digest('hex') };
    });
    delete manifest.signature;
    manifest.signature = { alg: 'Ed25519', key_id: evil.keyId, value: sign(null, manifestMessage(manifest), evil.privateKey).toString('base64') };
    get('manifest.json').data = Buffer.from(JSON.stringify(manifest));
    const forged = zipStore(entries);
    expect(verifyPackBytes(forged, { expectKey: key.keyId })).toMatchObject({ ok: false, failedStep: 'manifest' });
    // Unpinned, a full re-sign is indistinguishable; the report says so explicitly.
    const unpinned = verifyPackBytes(forged);
    expect(unpinned.ok).toBe(true);
    expect(unpinned.steps.join('\n')).toMatch(/NOT pinned/);
  });

  it('runs offline as `node verify.mjs pack.zip` in an empty folder without the app', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-pack-'));
    try {
      writeFileSync(join(dir, 'pack.zip'), zip);
      writeFileSync(join(dir, 'verify.mjs'), unzipCanonical(zip).find((e) => e.name === 'verify.mjs')!.data);
      writeFileSync(join(dir, 'bad.zip'), flip(zip, Math.floor(zip.length / 2)));
      const run = (f: string, ...extra: string[]) =>
        spawnSync(process.execPath, ['verify.mjs', f, ...extra], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production' } });
      const ok = run('pack.zip', '--expect-key', key.keyId);
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).toMatch(/PASS/);
      const bad = run('bad.zip');
      expect(bad.status).toBe(1);
      expect(bad.stdout).toMatch(/FAIL/);
      expect(run('pack.zip', '--expect-key', 'tb-0000000000000000').status).toBe(1);
      expect(run('missing.zip').status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('verify.mjs stays equivalent to the app verifier', () => {
  it('passes the full randomised tamper suite on its own', () => {
    const s = runTamperSuite({
      cases: 640,
      seed: 99,
      verifier: (rows, cps, pub, o) => verifyChainJs(rows, cps, publicKeyMap(pub), o),
    });
    expect(s.failures).toEqual([]);
    expect(s.detected).toBe(s.cases);
    expect(s.controlFalsePositives).toBe(0);
  });

  it('canonicalises exactly like src/lib/canonical.ts (fuzz)', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const gen = (d: number): unknown => {
      const t = Math.floor(rnd() * (d > 3 ? 4 : 6));
      if (t === 0) return rnd() < 0.5 ? null : rnd() < 0.5;
      if (t === 1) return [0, -0, 1e21, 1e-7, 0.1 + 0.2, -123.456, 2 ** 53, Math.floor(rnd() * 1e9)][Math.floor(rnd() * 8)];
      if (t === 2) return ['', 'a', 'é€😀', '\u0000\u001f\u007f', '"\\/', ' '][Math.floor(rnd() * 6)];
      if (t === 3) return String(rnd());
      if (t === 4) return Array.from({ length: Math.floor(rnd() * 4) }, () => gen(d + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(rnd() * 5) }, () => [String.fromCharCode(32 + Math.floor(rnd() * 300)) + rnd(), gen(d + 1)]));
    };
    for (let i = 0; i < 2000; i++) {
      const v = gen(0);
      expect(canonicalJs(v)).toBe(canonicalTs(v));
    }
  });
});
