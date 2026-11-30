import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  appendEvents,
  checkpointHead,
  readCheckpoints,
  readEvents,
  verifyStoredChain,
} from '@/lib/chain/store';
import type { JsonValue } from '@/lib/canonical';
import { freshDb, prepared, TEST_TENANT as T } from './helpers';

const fail = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return String((e as Error & { cause?: Error }).cause?.message ?? (e as Error).message);
  }
  throw new Error('expected the statement to fail');
};

describe('A1: append-only at the DB level', () => {
  it('UPDATE, DELETE and TRUNCATE on events and checkpoints fail', async () => {
    const { db, pg, key } = await freshDb();
    await appendEvents(db, T, [prepared(), prepared()], { key });
    await checkpointHead(db, T, key);
    for (const stmt of [
      `UPDATE events SET actor = 'reviewer:x' WHERE seq = 1`,
      `UPDATE events SET payload = '{}'::jsonb`,
      `DELETE FROM events WHERE seq = 2`,
      `TRUNCATE events CASCADE`,
      `UPDATE checkpoints SET signature = 'x'`,
      `DELETE FROM checkpoints`,
      `TRUNCATE checkpoints CASCADE`,
      `DELETE FROM signing_keys`,
      `UPDATE signing_keys SET public_key_spki = 'x'`,
    ]) {
      await expect(pg.query(stmt), stmt).rejects.toThrow(/append-only|not allowed/);
    }
    const { rows } = await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM events');
    expect(rows[0]!.n).toBe(2);
    // retiring a key once is the single permitted update
    await pg.query(`UPDATE signing_keys SET retired_at = now()`);
    await expect(pg.query(`UPDATE signing_keys SET retired_at = NULL`)).rejects.toThrow(/not allowed/);
  });

  it('an INSERT that does not extend the head is refused', async () => {
    const { db, pg, key } = await freshDb();
    await appendEvents(db, T, [prepared(), prepared()], { key });
    const [last] = await readEvents(db, T, { fromSeq: 2 });
    const copy = (seq: number, prevHex: string) => `
      INSERT INTO events (tenant_id, seq, decision_id, kind, system_id, system_version, actor, payload,
        payload_sha256, occurred_at, idempotency_key, prev_hash, hash)
      VALUES ('${T}', ${seq}, 'd', 'input', 's', '1', 'system', '{}', 'x', now(), 'k${seq}${prevHex.slice(0, 4)}',
        '\\x${prevHex}', '\\x${'ab'.repeat(32)}')`;
    expect(await fail(pg.query(copy(4, last!.hash)))).toMatch(/does not extend head/);
    expect(await fail(pg.query(copy(3, 'cd'.repeat(32))))).toMatch(/prev_hash/);
  });

  it('corrections are new events', async () => {
    const { db, key } = await freshDb();
    await appendEvents(db, T, [prepared({ decision_id: 'd1', kind: 'output', payload: { outcome: 'refer' } })], { key });
    await appendEvents(
      db,
      T,
      [prepared({ decision_id: 'd1', kind: 'human_review', actor: 'reviewer:rv-01', payload: { corrects_seq: 1, outcome: 'approve' } })],
      { key },
    );
    const rows = await readEvents(db, T, { decisionId: 'd1' });
    expect(rows.map((r) => r.kind)).toEqual(['output', 'human_review']);
    expect(await verifyStoredChain(db, T)).toMatchObject({ ok: true, checked: 2 });
  });
});

describe('chain writer', () => {
  it('assigns contiguous seqs, links hashes and verifies from the DB', async () => {
    const { db, key } = await freshDb();
    for (let b = 0; b < 5; b++) await appendEvents(db, T, Array.from({ length: 40 }, () => prepared()), { key });
    const rows = await readEvents(db, T);
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(rows[0]!.prev_hash).toBe('00'.repeat(32));
    expect(await verifyStoredChain(db, T)).toMatchObject({ ok: true, checked: 200, headSeq: 200 });
  });

  it('round-trips payload JSON exactly (numbers, unicode, nesting) so hashes recompute', async () => {
    const { db, key } = await freshDb();
    const payloads: JsonValue[] = [
      { a: 0.1, b: 1e21, c: -0, d: 333333333.33333329, e: 9007199254740991, f: 5e-324 },
      { s: 'é € 😀 \n\t "q" \\', arr: [true, false, null, [], {}] },
      { 'z-key': 1, 'a-key': { deep: { deeper: [1, { x: 'y' }] } } },
    ];
    await appendEvents(db, T, payloads.map((payload) => prepared({ payload })), { key });
    expect(await verifyStoredChain(db, T)).toMatchObject({ ok: true, checked: 3 });
  });

  it('is idempotent across and within batches', async () => {
    const { db, key } = await freshDb();
    const e = prepared();
    const first = await appendEvents(db, T, [e], { key });
    const again = await appendEvents(db, T, [e, prepared(), e], { key });
    expect(first.results).toEqual([{ seq: 1, duplicate: false }]);
    expect(again.results).toEqual([
      { seq: 1, duplicate: true },
      { seq: 2, duplicate: false },
      { seq: 1, duplicate: true },
    ]);
    expect((await readEvents(db, T)).length).toBe(2);
  });

  it('serialises concurrent appends into one strictly ordered chain', async () => {
    const { db, key } = await freshDb();
    await Promise.all(Array.from({ length: 10 }, () => appendEvents(db, T, Array.from({ length: 20 }, () => prepared()), { key })));
    expect(await verifyStoredChain(db, T)).toMatchObject({ ok: true, checked: 200 });
  });

  it('keeps tenants on separate chains', async () => {
    const { db, key } = await freshDb();
    await db.execute(sql`INSERT INTO tenants (id, name, api_key_id, hmac_secret_ref, hash_salt) VALUES ('other', 'Other', 'key_other', 'env:X', 's')`);
    await appendEvents(db, T, [prepared(), prepared()], { key });
    await appendEvents(db, 'other', [prepared()], { key });
    expect((await readEvents(db, 'other'))[0]!.seq).toBe(1);
    expect(await verifyStoredChain(db, 'other')).toMatchObject({ ok: true, checked: 1 });
  });
});

describe('checkpoints', () => {
  it('signs every N events', async () => {
    const { db, key } = await freshDb();
    const policy = { everyEvents: 50, maxAgeMs: 3_600_000 };
    for (let b = 0; b < 6; b++) await appendEvents(db, T, Array.from({ length: 20 }, () => prepared()), { key, policy });
    expect((await readCheckpoints(db, T)).map((c) => c.seq)).toEqual([60, 120]);
  });

  it('signs the first checkpoint hourly even if the chain was never sealed', async () => {
    const { db, key } = await freshDb();
    const policy = { everyEvents: 500, maxAgeMs: 3_600_000 };
    await appendEvents(db, T, [prepared()], { key, policy });
    expect(await readCheckpoints(db, T)).toHaveLength(0);
    const later = () => new Date(Date.now() + 2 * 3_600_000);
    await appendEvents(db, T, [prepared()], { key, policy, now: later });
    expect((await readCheckpoints(db, T)).map((c) => c.seq)).toEqual([2]);
  });

  it('signs hourly when traffic is light', async () => {
    const { db, key } = await freshDb();
    let t = Date.UTC(2026, 10, 30, 8);
    const now = () => new Date(t);
    const policy = { everyEvents: 500, maxAgeMs: 3_600_000 };
    await appendEvents(db, T, [prepared()], { key, policy, now });
    await checkpointHead(db, T, key, now);
    t += 30 * 60_000;
    await appendEvents(db, T, [prepared()], { key, policy, now });
    t += 31 * 60_000;
    await appendEvents(db, T, [prepared()], { key, policy, now });
    expect((await readCheckpoints(db, T)).map((c) => c.seq)).toEqual([1, 3]);
  });

  it('checkpointHead is a no-op when the head is already signed', async () => {
    const { db, key } = await freshDb();
    expect(await checkpointHead(db, T, key)).toBeNull();
    await appendEvents(db, T, [prepared()], { key });
    const a = await checkpointHead(db, T, key);
    const b = await checkpointHead(db, T, key);
    expect(b).toEqual(a);
    expect((await readCheckpoints(db, T)).length).toBe(1);
  });
});

describe('tampering with the stored log (triggers bypassed by a superuser)', () => {
  async function tampered(mutation: string) {
    const { db, pg, key } = await freshDb();
    const policy = { everyEvents: 10, maxAgeMs: 3_600_000 };
    for (let b = 0; b < 3; b++) await appendEvents(db, T, Array.from({ length: 10 }, () => prepared()), { key, policy });
    await appendEvents(db, T, Array.from({ length: 5 }, () => prepared()), { key, policy });
    await pg.exec(`SET session_replication_role = replica; ${mutation}; SET session_replication_role = origin;`);
    return verifyStoredChain(db, T);
  }
  it.each([
    [`UPDATE events SET payload = jsonb_set(payload, '{n}', '0') WHERE seq = 7`, 'modified', 7],
    [`UPDATE events SET actor = 'reviewer:forged' WHERE seq = 33`, 'modified', 33],
    [`DELETE FROM events WHERE seq = 12`, 'missing', 12],
    [`DELETE FROM events WHERE seq > 25`, 'truncated', 26],
    [`UPDATE checkpoints SET head_hash = (SELECT hash FROM events WHERE seq = 19) WHERE seq = 20`, 'bad_checkpoint', 20],
    [`DELETE FROM checkpoints WHERE seq = 30; UPDATE events SET occurred_at = occurred_at - interval '1 day' WHERE seq = 34`, 'modified', 34],
  ])('%s -> %s at %d', async (mutation, kind, seq) => {
    expect(await tampered(mutation)).toMatchObject({ ok: false, kind, firstBadSeq: seq });
  });
});
