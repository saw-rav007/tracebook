import { createHmac, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTraceBook, TraceBookError, type TraceBookEvent } from './index';

const endpoint = 'http://localhost:3103/api/v1/events';
const keyId = 'synthetic-key-id';
const secret = 'synthetic-signing-fixture';
const start = Date.UTC(2026, 10, 30, 9);
const now = () => new Date(start);
const input = { decision_id: 'decision-1', kind: 'input', payload: { text: 'synthetic café' } } as const;
const model = { provider: 'mock', name: 'example', version: '1', params: { temperature: 0 } };

interface CapturedRequest {
  timestamp: string;
  signature: string;
  rawBody: string;
  events: TraceBookEvent[];
}

function scriptFetch(...steps: ((request: CapturedRequest) => Response | Promise<void>)[]) {
  const requests: CapturedRequest[] = [];
  const stored = new Map<string, number>();
  const fetch: typeof globalThis.fetch = async (url, init) => {
    expect(url).toBe(endpoint);
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('X-TB-Key')).toBe(keyId);
    const timestamp = headers.get('X-TB-Timestamp') ?? '';
    expect(timestamp).toMatch(/^\d+$/);
    const signature = headers.get('X-TB-Signature') ?? '';
    expect(signature).toMatch(/^v1=[0-9a-f]{64}$/);
    const rawBody = init?.body as string;
    expect(signature).toBe(`v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`);
    const { events } = JSON.parse(rawBody) as { events: TraceBookEvent[] };
    const request = { timestamp, signature, rawBody, events };
    const step = steps[requests.length];
    requests.push(request);
    const scripted = await step?.(request);
    if (scripted) return scripted;

    const results = events.map(({ idempotency_key }) => {
      const existing = stored.get(idempotency_key);
      if (existing !== undefined) return { idempotency_key, seq: existing, duplicate: true };
      const seq = stored.size + 1;
      stored.set(idempotency_key, seq);
      return { idempotency_key, seq, duplicate: false };
    });
    const duplicates = results.filter(({ duplicate }) => duplicate).length;
    return Response.json({ accepted: results.length - duplicates, duplicates, results, redactions: 0 });
  };
  return { fetch, requests };
}

function httpError(status: number, error: string, headers?: HeadersInit, issues?: unknown) {
  return Response.json({ error, message: 'Scripted ingest failure', issues }, { status, headers });
}

const defaults = {
  endpoint, keyId, secret, systemId: 'synthetic-system', systemVersion: '1.0.0',
  flushIntervalMs: 0, now,
};

beforeEach(() => {
  if (!globalThis.crypto) vi.stubGlobal('crypto', webcrypto);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TraceBook delivery', () => {
  it('signs the exact JSON bytes and fills the event defaults', async () => {
    const { fetch, requests } = scriptFetch();
    const client = createTraceBook({ ...defaults, fetch, batchSize: 1 });

    await expect(client.record(input)).resolves.toEqual({ seq: 1, duplicate: false });
    expect(requests[0].timestamp).toBe(String(start / 1000));
    expect(requests[0].events).toEqual([{
      ...input, actor: 'system', model: null, system_id: defaults.systemId, system_version: defaults.systemVersion,
      occurred_at: now().toISOString(), idempotency_key: 'decision-1:input:1',
    }]);
  });

  it('sends 120 events in ordered batches of 50, 50, and 20', async () => {
    const { fetch, requests } = scriptFetch();
    const client = createTraceBook({ ...defaults, fetch });
    const receipts = Promise.all(Array.from({ length: 120 }, (_, n) => client.record({ ...input, payload: n })));
    expect(client.pending()).toBe(120);

    await client.flush();
    expect(requests.map(({ events }) => events.length)).toEqual([50, 50, 20]);
    expect(requests.flatMap(({ events }) => events.map(({ payload }) => payload)))
      .toEqual(Array.from({ length: 120 }, (_, n) => n));
    expect((await receipts).map(({ seq }) => seq)).toEqual(Array.from({ length: 120 }, (_, n) => n + 1));
    expect(client.pending()).toBe(0);
  });

  it('flushes a partial batch on the interval', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = scriptFetch();
    const client = createTraceBook({ ...defaults, fetch, flushIntervalMs: 100 });
    const receipt = client.record(input);

    await vi.advanceTimersByTimeAsync(99);
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(receipt).resolves.toEqual({ seq: 1, duplicate: false });
    expect(requests).toHaveLength(1);
  });

  it('preserves explicit fields and counts each event within its decision', async () => {
    const { fetch, requests } = scriptFetch();
    const options = { ...defaults, fetch };
    const client = createTraceBook(options);
    const date = new Date(start - 1000);
    const receipts = Promise.all([
      client.record(input),
      client.record({ ...input, kind: 'output', idempotency_key: 'custom', actor: 'user:synthetic', occurred_at: date }),
      client.record({ ...input, decision_id: 'decision-2' }),
      client.record({ ...input, kind: 'tool_call', occurred_at: date.toISOString() }),
      client.record({ ...input, idempotency_key: 'custom' }),
    ]);

    await client.flush();
    expect(requests[0].events.map(({ idempotency_key }) => idempotency_key)).toEqual([
      'decision-1:input:1', 'custom', 'decision-2:input:1', 'decision-1:tool_call:3', 'custom',
    ]);
    expect(requests[0].events[1]).toMatchObject({ actor: 'user:synthetic', occurred_at: date.toISOString() });
    expect(requests[0].events[3].occurred_at).toBe(date.toISOString());
    expect((await receipts)[4]).toEqual({ seq: 2, duplicate: true });

    const restarted = createTraceBook({ ...options, batchSize: 1 });
    await expect(restarted.record(input)).resolves.toEqual({ seq: 1, duplicate: true });
  });

  it('replays identical bytes after HTTP 500 and signs again with the fresh clock', async () => {
    const { fetch, requests } = scriptFetch(() => httpError(500, 'internal_error'));
    let time = start;
    const random = () => 0.25;
    const sleep = vi.fn(async () => { time += 2000; });
    const client = createTraceBook({ ...defaults, fetch, now: () => new Date(time), random, sleep, batchSize: 1 });
    const payload = { value: 1 };
    const receipt = client.record({ ...input, payload });
    payload.value = 2;

    await expect(receipt).resolves.toEqual({ seq: 1, duplicate: false });
    expect(sleep).toHaveBeenCalledExactlyOnceWith(50);
    expect(requests).toHaveLength(2);
    expect(requests[1].rawBody).toBe(requests[0].rawBody);
    expect(requests[1].events[0].payload).toEqual({ value: 1 });
    expect(requests.map(({ timestamp }) => timestamp)).toEqual([String(start / 1000), String(start / 1000 + 2)]);
    expect(requests[1].signature).not.toBe(requests[0].signature);
  });

  it('waits for Retry-After on HTTP 429', async () => {
    const { fetch, requests } = scriptFetch(() => httpError(429, 'rate_limited', { 'Retry-After': '3' }));
    const sleep = vi.fn(async () => {});
    const client = createTraceBook({ ...defaults, fetch, sleep, batchSize: 1 });

    await expect(client.record(input)).resolves.toEqual({ seq: 1, duplicate: false });
    expect(sleep).toHaveBeenCalledExactlyOnceWith(3000);
    expect(requests).toHaveLength(2);
  });

  it('retries network failures with capped exponential jitter and rejects when exhausted', async () => {
    const networkFailure = () => { throw new TypeError('Connection lost'); };
    const { fetch, requests } = scriptFetch(networkFailure, networkFailure, networkFailure);
    const sleep = vi.fn(async () => {});
    const onError = vi.fn();
    const client = createTraceBook({
      ...defaults, fetch, sleep, batchSize: 1, maxRetries: 2, baseDelayMs: 6000, random: () => 0.5, onError,
    });

    await expect(client.record(input)).rejects.toMatchObject({ code: 'network_error', message: 'Connection lost' });
    expect(requests).toHaveLength(3);
    expect(sleep.mock.calls).toEqual([[3000], [5000]]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(TraceBookError), requests[0].events);
  });

  it('rejects a whole HTTP 400 batch with the same typed error and its issues', async () => {
    const issues = [{ path: 'events.0.actor', message: 'Invalid actor' }];
    const { fetch, requests } = scriptFetch(() => httpError(400, 'schema_violation', undefined, issues));
    const onError = vi.fn();
    const sleep = vi.fn(async () => {});
    const client = createTraceBook({ ...defaults, fetch, batchSize: 2, sleep, onError });
    const settled = await Promise.allSettled([client.record(input), client.record(input)]);
    const [[error, events]] = onError.mock.calls;

    expect(error).toBeInstanceOf(TraceBookError);
    expect(error).toMatchObject({ status: 400, code: 'schema_violation', message: 'Scripted ingest failure', issues });
    expect(events).toEqual(requests[0].events);
    expect(settled).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }]);
    expect(requests).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'invalid_json'],
    [401, 'unauthorized'],
    [413, 'body_too_large'],
    [415, 'unsupported_media_type'],
  ])('does not retry HTTP %s (%s)', async (status, code) => {
    const { fetch, requests } = scriptFetch(() => httpError(status, code));
    const client = createTraceBook({ ...defaults, fetch, batchSize: 1 });
    await expect(client.record(input)).rejects.toMatchObject({ status, code });
    expect(requests).toHaveLength(1);
  });

  it('refreshes a stale timestamp once and then succeeds', async () => {
    const { fetch, requests } = scriptFetch(() => httpError(401, 'stale_timestamp'));
    const sleep = vi.fn(async () => {});
    const client = createTraceBook({ ...defaults, fetch, maxRetries: 0, batchSize: 1, sleep });

    await expect(client.record(input)).resolves.toEqual({ seq: 1, duplicate: false });
    expect(requests).toHaveLength(2);
    expect(requests[1].timestamp).not.toBe(requests[0].timestamp);
    expect(requests[1].signature).not.toBe(requests[0].signature);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('rejects a second stale timestamp without retrying again', async () => {
    const stale = () => httpError(401, 'stale_timestamp');
    const { fetch, requests } = scriptFetch(stale, stale);
    const client = createTraceBook({ ...defaults, fetch, batchSize: 1 });

    await expect(client.record(input)).rejects.toMatchObject({ status: 401, code: 'stale_timestamp' });
    expect(requests).toHaveLength(2);
  });

  it('does not send a newer batch while the first batch is in flight', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const firstRequest = new Promise<void>((resolve) => { started = resolve; });
    const { fetch, requests } = scriptFetch(async () => {
      started();
      await blocked;
    });
    const client = createTraceBook({ ...defaults, fetch, batchSize: 1 });
    const first = client.record(input);
    await firstRequest;
    const second = client.record({ ...input, payload: 'second' });
    const flushing = client.flush();
    expect(client.pending()).toBe(2);
    expect(requests).toHaveLength(1);
    release();

    await Promise.all([first, second, flushing]);
    expect(requests.map(({ events }) => events[0].payload)).toEqual([input.payload, 'second']);
  });

  it('flushes a partial batch on close and clears its timer', async () => {
    vi.useFakeTimers();
    const { fetch, requests } = scriptFetch();
    const client = createTraceBook({ ...defaults, fetch, flushIntervalMs: 1000 });
    const receipt = client.record(input);
    expect(vi.getTimerCount()).toBe(1);

    await client.close();
    await expect(receipt).resolves.toEqual({ seq: 1, duplicate: false });
    expect(vi.getTimerCount()).toBe(0);
    expect(requests).toHaveLength(1);
    expect(client.pending()).toBe(0);
  });
});

describe('withTrace', () => {
  it('enqueues input, model_call, scoped events, and output in call order', async () => {
    const { fetch, requests } = scriptFetch();
    let time = start;
    const client = createTraceBook({ ...defaults, fetch, now: () => new Date(time) });
    const result = await client.withTrace('wrapped', ({ decisionId, record }) => {
      expect(decisionId).toBe('wrapped');
      void record({ kind: 'retrieval', payload: ['synthetic-document'] });
      time += 42;
      return { answer: 'synthetic result' };
    }, { input: input.payload, model });

    await client.close();
    expect(result).toEqual({ answer: 'synthetic result' });
    expect(requests[0].events).toMatchObject([
      { decision_id: 'wrapped', kind: 'input', payload: input.payload },
      { decision_id: 'wrapped', kind: 'model_call', model, payload: { started_at: now().toISOString() } },
      { decision_id: 'wrapped', kind: 'retrieval', payload: ['synthetic-document'] },
      { decision_id: 'wrapped', kind: 'output', payload: { result, latency_ms: 42 } },
    ]);
  });

  it('records the error output and rethrows the original error', async () => {
    const { fetch, requests } = scriptFetch();
    let time = start;
    const client = createTraceBook({ ...defaults, fetch, now: () => new Date(time) });
    const error = new Error('Synthetic failure');
    await expect(client.withTrace('wrapped', async () => {
      time += 15;
      throw error;
    })).rejects.toBe(error);

    await client.flush();
    expect(requests[0].events).toMatchObject([
      { decision_id: 'wrapped', kind: 'model_call', model: null },
      { decision_id: 'wrapped', kind: 'output', payload: { error: error.message, latency_ms: 15 } },
    ]);
  });

  it('returns a non-serializable result and leaves it out of the output payload', async () => {
    const { fetch, requests } = scriptFetch();
    const client = createTraceBook({ ...defaults, fetch });
    await expect(client.withTrace('wrapped', () => 42n)).resolves.toBe(42n);

    await client.close();
    expect(requests[0].events[1].payload).toEqual({ latency_ms: 0 });
  });
});
