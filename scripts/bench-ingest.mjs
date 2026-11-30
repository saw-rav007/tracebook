import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

function positiveInteger(name, value, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error(`--${name} must be an integer from 1 to ${max}`);
  }
  return number;
}

function percentile(sorted, fraction) {
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function main() {
  const { values } = parseArgs({ options: {
    url: { type: 'string' },
    batches: { type: 'string', default: '40' },
    'batch-size': { type: 'string', default: '500' },
    singles: { type: 'string', default: '300' },
    json: { type: 'string' },
  } });
  if (!values.url) throw new Error('Usage: node scripts/bench-ingest.mjs --url http://localhost:3103 [--batches 40] [--batch-size 500] [--singles 300] [--json out.json]');
  const endpoint = new URL('/api/v1/events', values.url);
  if (!['http:', 'https:'].includes(endpoint.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('The ingest benchmark requires a loopback HTTP(S) URL');
  }
  const batches = positiveInteger('batches', values.batches);
  const batchSize = positiveInteger('batch-size', values['batch-size'], 500);
  const singles = positiveInteger('singles', values.singles);
  if (existsSync('.env.local')) process.loadEnvFile?.('.env.local');
  const secret = process.env.DEMO_TENANT_HMAC_SECRET;
  if (!secret) throw new Error('Set DEMO_TENANT_HMAC_SECRET or run npm run keys');

  const runId = `bench-${randomUUID()}`;
  let index = 0;
  function event() {
    const i = index++;
    return {
      decision_id: `${runId}:${i}`,
      idempotency_key: `${runId}:${i}`,
      occurred_at: new Date().toISOString(),
      kind: 'tool_call', system_id: 'bench', system_version: '1', actor: 'system',
      payload: { i, note: 'synthetic bench event' },
    };
  }

  let rateLimitedRetries = 0;
  async function send(payload, expected, attempt = 0) {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    const start = performance.now();
    const response = await fetch(endpoint, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: {
        'Content-Type': 'application/json', 'X-TB-Key': 'tbk_northbeam_demo',
        'X-TB-Timestamp': ts, 'X-TB-Signature': `v1=${signature}`,
      },
    });
    const raw = await response.text();
    const elapsedMs = performance.now() - start;
    if (response.status === 429 && attempt < 5) {
      // Honour Retry-After like the SDK does; counted and reported, and the wait is included in wall time.
      rateLimitedRetries++;
      await new Promise((r) => setTimeout(r, 1000 * Math.max(1, Number(response.headers.get('Retry-After')) || 1)));
      return send(payload, expected, attempt + 1);
    }
    if (response.status !== 200) throw new Error(`Ingest returned HTTP ${response.status}: ${raw.slice(0, 300)}`);
    const { accepted } = JSON.parse(raw);
    if (accepted !== expected) throw new Error(`Expected ${expected} accepted events, got ${accepted}`);
    return { accepted, elapsedMs };
  }

  const sendBatch = () => send({ events: Array.from({ length: batchSize }, event) }, batchSize);
  async function throughput(senders) {
    let next = 0;
    let accepted = 0;
    const start = performance.now();
    await Promise.all(Array.from({ length: senders }, async () => {
      while (next++ < batches) {
        const result = await sendBatch();
        accepted += result.accepted;
      }
    }));
    const elapsedMs = performance.now() - start;
    if (accepted !== batches * batchSize) throw new Error('Batch acceptance counts do not add up');
    return { senders, batches, batchSize, accepted, elapsedMs, eventsPerSec: accepted * 1000 / elapsedMs };
  }

  await sendBatch();
  await sendBatch();
  const sequential = await throughput(1);
  const concurrent = await throughput(4);
  const latencies = [];
  let accepted = 0;
  for (let i = 0; i < singles; i++) {
    const result = await send(event(), 1);
    accepted += result.accepted;
    latencies.push(result.elapsedMs);
  }
  if (accepted !== singles) throw new Error('Single-event acceptance counts do not add up');
  latencies.sort((a, b) => a - b);
  const result = {
    rateLimitedRetries,
    sequential, concurrent, singles, ingestEventsPerSec: Math.max(sequential.eventsPerSec, concurrent.eventsPerSec),
    ingestP50Ms: percentile(latencies, 0.50),
    ingestP95Ms: percentile(latencies, 0.95),
    ingestP99Ms: percentile(latencies, 0.99),
  };
  if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`Ingest: 1 sender ${sequential.eventsPerSec.toFixed(1)} events/s, 4 senders ${concurrent.eventsPerSec.toFixed(1)} events/s, single-event p50/p95/p99 ${result.ingestP50Ms.toFixed(2)}/${result.ingestP95Ms.toFixed(2)}/${result.ingestP99Ms.toFixed(2)} ms, 429 retries ${rateLimitedRetries}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
