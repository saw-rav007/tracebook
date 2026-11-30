import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/v1/checkpoints/route';
import { POST } from '@/app/api/v1/events/route';
import { getApp } from '@/lib/app';
import { checkpointHead } from '@/lib/chain/store';
import { getDbHandle } from '@/lib/db/client';
import { signRequest } from '@/lib/ingest/auth';
import { freshIngest, ingestEvent } from './helpers';

describe('ingest authentication', () => {
  let fixture: Awaited<ReturnType<typeof freshIngest>>;
  const body = JSON.stringify(ingestEvent());

  beforeAll(async () => { fixture = await freshIngest(); }, 30_000);
  afterAll(async () => { await fixture.close(); });

  it('accepts a valid signature', async () => {
    const response = await fixture.handler(fixture.request(body));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ accepted: 1, duplicates: 0 });
  });

  it('returns identical responses for unknown keys and bad signatures', async () => {
    const wrong = await fixture.handler(fixture.request(body, {
      'X-TB-Signature': signRequest('wrong-fixture-secret', fixture.timestamp, body),
    }));
    const unknown = await fixture.handler(fixture.request(body, { 'X-TB-Key': 'unknown-fixture-key' }));
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    const unauthorized = await wrong.json();
    expect(unauthorized).toMatchObject({ error: 'unauthorized' });
    expect(await unknown.json()).toEqual(unauthorized);
  });

  it('rejects a changed body and a changed timestamp', async () => {
    const signature = signRequest(fixture.secret, fixture.timestamp, body);
    const changedBody = await fixture.handler(fixture.request(body + ' ', { 'X-TB-Signature': signature }));
    const changedTime = await fixture.handler(fixture.request(body, {
      'X-TB-Timestamp': String(Number(fixture.timestamp) + 1),
    }));
    for (const response of [changedBody, changedTime]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'unauthorized' });
    }
  });

  it.each(['X-TB-Key', 'X-TB-Timestamp', 'X-TB-Signature'])('requires %s', async (header) => {
    const request = fixture.request(body);
    request.headers.delete(header);
    const response = await fixture.handler(request);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'missing_auth' });
  });

  it.each(['v1=00', 'v1=' + 'F'.repeat(64), 'v2=' + '0'.repeat(64)])('rejects malformed signatures', async (signature) => {
    const response = await fixture.handler(fixture.request(body, { 'X-TB-Signature': signature }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'unauthorized' });
  });

  it('rejects a signed fractional timestamp', async () => {
    const timestamp = fixture.timestamp + '.0';
    const response = await fixture.handler(fixture.request(body, {
      'X-TB-Timestamp': timestamp,
      'X-TB-Signature': signRequest(fixture.secret, timestamp, body),
    }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'unauthorized' });
  });

  it.each([-301, 301, -299, 299])('checks the timestamp window at offset %i seconds', async (offset) => {
    const timestamp = String(Number(fixture.timestamp) + offset);
    const response = await fixture.handler(fixture.request(body, {
      'X-TB-Timestamp': timestamp,
      'X-TB-Signature': signRequest(fixture.secret, timestamp, body),
    }));
    expect(response.status).toBe(Math.abs(offset) > 300 ? 401 : 200);
    if (response.status === 401) expect(await response.json()).toMatchObject({ error: 'stale_timestamp' });
  });

  it('rejects a captured request replayed after six minutes', async () => {
    const request = fixture.request(JSON.stringify(ingestEvent()));
    const replay = request.clone();
    expect((await fixture.handler(request)).status).toBe(200);
    fixture.setNow(fixture.initialNow + 360_000);
    try {
      const response = await fixture.handler(replay);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'stale_timestamp' });
    } finally {
      fixture.setNow(fixture.initialNow);
    }
  });
});

it('shares initialization and serves public checkpoints from the routes', async () => {
  const secret = 'synthetic-demo-route-fixture';
  vi.stubEnv('DEMO_TENANT_HMAC_SECRET', secret);
  vi.stubEnv('TRACEBOOK_SIGNING_KEY', undefined);
  try {
    const init = getApp();
    expect(getApp()).toBe(init);
    const { db, signingKey } = await init;
    const body = JSON.stringify(ingestEvent());
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await POST(new Request('http://localhost/api/v1/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-TB-Key': 'tbk_northbeam_demo',
        'X-TB-Timestamp': timestamp,
        'X-TB-Signature': signRequest(secret, timestamp, body),
      },
      body,
    }));
    expect(response.status).toBe(200);
    const checkpoint = await checkpointHead(db, 'northbeam-demo', signingKey);
    expect(checkpoint).toMatchObject({ seq: 1 });

    const publicResponse = await GET(new Request('http://localhost/api/v1/checkpoints'));
    expect(publicResponse.status).toBe(200);
    expect(publicResponse.headers.get('Cache-Control')).toBe('no-store');
    expect(await publicResponse.json()).toEqual({
      tenant: 'northbeam-demo',
      checkpoints: [checkpoint],
      public_keys: [{ key_id: signingKey.keyId, public_key_spki: signingKey.publicKeySpki }],
    });
    const other = await GET(new Request('http://localhost/api/v1/checkpoints?tenant=other'));
    expect(await other.json()).toMatchObject({ tenant: 'other', checkpoints: [] });
  } finally {
    vi.unstubAllEnvs();
    const handle = getDbHandle();
    if (handle.driver === 'pglite') await handle.db.$client.close();
  }
});
