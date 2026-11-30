# TraceBook SDK

Record signed decision events from a server-side TypeScript application. Use Node.js 18+ or an edge runtime with Web Crypto and Fetch. On Node.js 18, enable global Web Crypto with `--experimental-global-webcrypto` if needed.

```ts
import { createTraceBook } from '@tracebook/sdk';

const tracebook = createTraceBook({
  endpoint: 'http://localhost:3103/api/v1/events',
  keyId: process.env.TRACEBOOK_KEY_ID!,
  secret: process.env.TRACEBOOK_HMAC_SECRET!,
  systemId: 'northbeam-ap-intake',
  systemVersion: '1.0.0',
  onError(error) {
    console.error('TraceBook delivery failed', error.code);
  },
});

const receipt = tracebook.record({
  decision_id: 'synthetic-decision-1',
  kind: 'input',
  payload: { example: true },
});
await tracebook.flush();
console.log(await receipt);

const result = await tracebook.withTrace(
  'synthetic-decision-2',
  async () => ({ recommendation: 'review' }),
  {
    input: { example: true },
    model: { provider: 'mock', name: 'invoice-extractor', version: '1', params: {} },
  },
);

await tracebook.close();
```

Events batch by default at 50 events or one second. `record()` resolves with `{ seq, duplicate }` after acknowledgement. `withTrace()` queues trace events and returns the callback result. Use `flush()` to drain the queue on demand and `close()` before shutdown. If you disable the timer with `flushIntervalMs: 0`, flush partial batches before awaiting individual receipts.
