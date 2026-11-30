import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCheckpoints } from '@/lib/chain/store';
import { createIngestHandler } from '@/lib/ingest/handler';
import { eventInputSchema } from '@/lib/ingest/schema';
import { freshIngest, ingestEvent } from './helpers';

describe('ingest schema', () => {
  let fixture: Awaited<ReturnType<typeof freshIngest>>;

  beforeAll(async () => { fixture = await freshIngest(); }, 30_000);
  afterAll(async () => { await fixture.close(); });

  it.each([
    { patch: { 'hidden-field@example.test': 'hidden-value' }, path: '$', hidden: 'hidden-field@example.test' },
    { patch: { kind: 'hidden-kind' }, path: 'kind', hidden: 'hidden-kind' },
    { patch: { actor: 'John Smith' }, path: 'actor', hidden: 'John Smith' },
    { patch: { payload: 'private'.repeat(5_000) }, path: 'payload', hidden: 'privateprivate' },
    { patch: { payload: { value: 'hidden-string\u0000' } }, path: 'payload', hidden: 'hidden-string' },
    { patch: { payload: { 'hidden-key\u0000': true } }, path: 'payload', hidden: 'hidden-key' },
    {
      patch: { model: { provider: 'p', name: 'n', version: '1', params: { 'private-key': ['private-value'] } } },
      path: 'model.params',
      hidden: 'private-key',
    },
  ])('rejects invalid data at $path without echoing it', async ({ patch, path, hidden }) => {
    const response = await fixture.send({ ...ingestEvent(), ...patch });
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const text = await response.text();
    expect(text).not.toContain(hidden);
    expect(JSON.parse(text)).toMatchObject({
      error: 'schema_violation', issues: expect.arrayContaining([{ path, message: expect.any(String) }]),
    });
  });

  it('reports nested paths in batches', async () => {
    const response = await fixture.send({ events: [ingestEvent(), { ...ingestEvent(), kind: 'hidden-kind' }] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      issues: expect.arrayContaining([{ path: 'events.1.kind', message: expect.any(String) }]),
    });
  });

  it('rejects 501 events and accepts 500 events', async () => {
    const events = Array.from({ length: 501 }, () => ingestEvent());
    const tooMany = await fixture.send({ events });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({
      issues: expect.arrayContaining([{ path: 'events', message: expect.any(String) }]),
    });
    const accepted = await fixture.send({ events: events.slice(0, 500) });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ accepted: 500, duplicates: 0 });
    expect(await readCheckpoints(fixture.db, fixture.tenantId)).toMatchObject([{ seq: 500 }]);
  });

  it('normalizes offset dates and applies model defaults', () => {
    const event = ingestEvent({ occurred_at: '2026-11-30T09:00:00+05:30' });
    expect(eventInputSchema.parse({ ...event, model: undefined })).toMatchObject({
      occurred_at: '2026-11-30T03:30:00.000Z', model: null,
    });
    expect(eventInputSchema.parse({ ...event, model: { provider: 'p', name: 'n', version: '1' } }).model)
      .toEqual({ provider: 'p', name: 'n', version: '1', params: {} });
    const params = JSON.parse('{"__proto__":true,"temperature":0.5}');
    const model = eventInputSchema.parse({ ...event, model: { provider: 'p', name: 'n', version: '1', params } }).model;
    expect(model?.params).toEqual(params);
    for (const occurred_at of ['1999-12-31T12:00:00Z', '2101-01-01T12:00:00Z']) {
      expect(eventInputSchema.safeParse({ ...event, occurred_at }).success).toBe(false);
    }
  });

  it('limits payload depth and rejects non-finite numbers', async () => {
    let nested: unknown = 'leaf';
    for (let i = 0; i < 16; i++) nested = [nested];
    expect(eventInputSchema.safeParse({ ...ingestEvent(), payload: nested }).success).toBe(true);
    expect(eventInputSchema.safeParse({ ...ingestEvent(), payload: [nested] }).success).toBe(false);
    const overflowing = JSON.stringify(ingestEvent({ payload: null })).replace('"payload":null', '"payload":1e500');
    expect((await fixture.handler(fixture.request(overflowing))).status).toBe(400);
  });

  it('rejects invalid JSON after authentication', async () => {
    const response = await fixture.handler(fixture.request('{"private-marker":'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_json', message: 'Request body is not valid JSON' });
  });

  it('checks media type and declared and actual body size before authentication', async () => {
    const limited = createIngestHandler({ db: fixture.db, signingKey: fixture.key, maxBodyBytes: 8 });
    const wrongType = await limited(fixture.request('123456789', { 'Content-Type': 'text/plain' }));
    expect(wrongType.status).toBe(415);
    const declared = await limited(fixture.request('{}', { 'Content-Length': '9' }));
    expect(declared.status).toBe(413);
    const actual = await limited(fixture.request('"🙂🙂"', { 'Content-Length': '2' }));
    expect(actual.status).toBe(413);
  });
});
