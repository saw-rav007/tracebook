import { webcrypto } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { POST } from '@/app/api/v1/events/route';
import { getIngestHandler } from '@/lib/app';
import { freshIngest } from '../../../tests/helpers';
import { createTraceBook } from './index';

vi.mock('@/lib/app', () => ({ getIngestHandler: vi.fn() }));

it('sends signed events through the app route and receives stored duplicate receipts', async () => {
  const server = await freshIngest();
  try {
    if (!globalThis.crypto) vi.stubGlobal('crypto', webcrypto);
    vi.mocked(getIngestHandler).mockResolvedValue(server.handler);
    const fetch: typeof globalThis.fetch = (url, init) => POST(new Request(url, init));
    const options = {
      endpoint: 'http://localhost:3103/api/v1/events',
      keyId: server.keyId,
      secret: server.secret,
      systemId: 'synthetic-system',
      systemVersion: '1.0.0',
      now: () => new Date(server.initialNow),
      batchSize: 2,
      fetch,
    };
    const client = createTraceBook(options);
    const input = { decision_id: 'integration-1', kind: 'input', payload: { value: 'café' } } as const;

    const receipts = await Promise.all([
      client.record(input),
      client.record({ ...input, kind: 'output', payload: { result: 'synthetic' } }),
    ]);
    expect(receipts).toEqual([{ seq: 1, duplicate: false }, { seq: 2, duplicate: false }]);
    await client.close();

    const restarted = createTraceBook(options);
    const receipt = restarted.record(input);
    await restarted.close();
    await expect(receipt).resolves.toEqual({ seq: 1, duplicate: true });
  } finally {
    vi.unstubAllGlobals();
    await server.close();
  }
});
