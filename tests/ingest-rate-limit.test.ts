import { expect, it } from 'vitest';
import { createRateLimiter } from '@/lib/ingest/rate-limit';
import { freshIngest, ingestEvent } from './helpers';

it('returns 429 with Retry-After when the burst is exhausted and refills', async () => {
  const limiter = createRateLimiter({ ratePerSec: 0.5, burst: 2 });
  const fixture = await freshIngest({ limiter });
  try {
    expect((await fixture.send(ingestEvent())).status).toBe(200);
    expect((await fixture.send(ingestEvent())).status).toBe(200);
    const response = await fixture.send(ingestEvent());
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: 'rate_limited' });
    expect(limiter.take('another-key', fixture.initialNow).ok).toBe(true);

    fixture.setNow(fixture.initialNow + 2_000);
    expect((await fixture.send(ingestEvent())).status).toBe(200);
  } finally {
    await fixture.close();
  }
});

it('evicts the least recently used key when more than 10000 keys are seen', () => {
  const limiter = createRateLimiter({ ratePerSec: 1, burst: 1 });
  for (let key = 0; key < 10_000; key++) expect(limiter.take(String(key), 0).ok).toBe(true);
  expect(limiter.take('0', 0).ok).toBe(false);
  expect(limiter.take('new', 0).ok).toBe(true);
  expect(limiter.take('0', 0).ok).toBe(false);
  expect(limiter.take('1', 0).ok).toBe(true);
});

it('unsigned requests naming a tenant key cannot drain that tenant\'s bucket (limit applies after auth)', async () => {
  const limiter = createRateLimiter({ ratePerSec: 0.001, burst: 2 });
  const fixture = await freshIngest({ limiter });
  try {
    for (let i = 0; i < 20; i++) {
      const forged = fixture.request(JSON.stringify(ingestEvent()), { 'X-TB-Signature': 'v1=' + '0'.repeat(64) });
      expect((await fixture.handler(forged)).status).toBe(401);
    }
    expect((await fixture.send(ingestEvent())).status).toBe(200);
    expect((await fixture.send(ingestEvent())).status).toBe(200);
    expect((await fixture.send(ingestEvent())).status).toBe(429);
  } finally {
    await fixture.close();
  }
});
