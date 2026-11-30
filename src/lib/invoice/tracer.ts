import { createTraceBook, type RecordEvent } from '@tracebook/sdk';
import { getIngestHandler } from '@/lib/app';
import { DEMO_TENANT } from '@/lib/tenants';
import { POSTING_SYSTEM, type Tracer } from './posting';

export function makeInProcessTracer(handler?: (request: Request) => Promise<Response>) {
  const secret = process.env.DEMO_TENANT_HMAC_SECRET;
  if (!secret) throw new Error('DEMO_TENANT_HMAC_SECRET is required for invoice intake');
  const sdk = createTraceBook({
    endpoint: 'http://tracebook.invalid/api/v1/events',
    keyId: DEMO_TENANT.api_key_id,
    secret,
    systemId: POSTING_SYSTEM.id,
    systemVersion: POSTING_SYSTEM.version,
    fetch: async (url, init) => (handler ?? await getIngestHandler())(new Request(url, init)),
    flushIntervalMs: 0,
  });

  return {
    async record(event: RecordEvent) {
      const receipt = sdk.record(event);
      const [result] = await Promise.all([receipt, sdk.flush()]);
      return result;
    },
    async recordBatch(events: RecordEvent[]) {
      const receipts = Promise.all(events.map((event) => sdk.record(event)));
      const [results] = await Promise.all([receipts, sdk.flush()]);
      return results;
    },
    flush: sdk.flush,
  } satisfies Tracer & { recordBatch(events: RecordEvent[]): Promise<unknown> };
}
