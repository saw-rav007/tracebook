import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readEvents } from '@/lib/chain/store';
import { freshIngest, ingestEvent } from './helpers';

describe('ingest idempotency', () => {
  let fixture: Awaited<ReturnType<typeof freshIngest>>;

  beforeAll(async () => { fixture = await freshIngest(); }, 30_000);
  afterAll(async () => { await fixture.close(); });

  it('returns the original sequence for two requests with the same key', async () => {
    const event = ingestEvent();
    const first = await fixture.send(event);
    const second = await fixture.send({ ...event, payload: 'different payload' });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toEqual({
      accepted: 1, duplicates: 0, redactions: 0,
      results: [{ idempotency_key: event.idempotency_key, seq: 1, duplicate: false }],
    });
    expect(await second.json()).toEqual({
      accepted: 0, duplicates: 1, redactions: 0,
      results: [{ idempotency_key: event.idempotency_key, seq: 1, duplicate: true }],
    });
    expect(await readEvents(fixture.db, fixture.tenantId)).toMatchObject([{ seq: 1, payload: event.payload }]);
  });

  it('stores one event for a duplicate within a batch', async () => {
    const event = ingestEvent();
    const response = await fixture.send({ events: [event, event] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      accepted: 1, duplicates: 1, results: [{ seq: 2, duplicate: false }, { seq: 2, duplicate: true }],
    });
    const stored = await readEvents(fixture.db, fixture.tenantId);
    expect(stored.filter((row) => row.idempotency_key === event.idempotency_key)).toHaveLength(1);
  });

  it('keeps result order for a mix of new and previously stored events', async () => {
    const known = ingestEvent();
    expect((await fixture.send(known)).status).toBe(200);
    const one = ingestEvent();
    const two = ingestEvent();
    const response = await fixture.send({ events: [one, known, two, one] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      accepted: 2, duplicates: 2,
      results: [
        { idempotency_key: one.idempotency_key, seq: 4, duplicate: false },
        { idempotency_key: known.idempotency_key, seq: 3, duplicate: true },
        { idempotency_key: two.idempotency_key, seq: 5, duplicate: false },
        { idempotency_key: one.idempotency_key, seq: 4, duplicate: true },
      ],
    });
    expect(await readEvents(fixture.db, fixture.tenantId)).toHaveLength(5);
  });
});
