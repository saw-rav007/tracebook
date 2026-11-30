import { TraceBookError } from './errors';
import { hmacSha256Hex } from './hmac';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type EventKind =
  | 'input' | 'retrieval' | 'model_call' | 'tool_call' | 'output' | 'human_review' | 'disclosure';
export type Actor = 'system' | `user:${string}` | `reviewer:${string}`;

export interface TraceModel {
  provider: string;
  name: string;
  version: string;
  params: Record<string, string | number | boolean | null>;
}

export interface RecordEvent {
  decision_id: string;
  kind: EventKind;
  actor?: Actor;
  model?: TraceModel | null;
  payload: JsonValue;
  occurred_at?: Date | string;
  idempotency_key?: string;
}

export interface TraceBookEvent extends Required<Omit<RecordEvent, 'occurred_at'>> {
  system_id: string;
  system_version: string;
  occurred_at: string;
}

export interface RecordReceipt {
  seq: number;
  duplicate: boolean;
}

export interface TraceBookOptions {
  endpoint: string;
  keyId: string;
  secret: string;
  systemId: string;
  systemVersion: string;
  fetch?: typeof fetch;
  batchSize?: number;
  flushIntervalMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  now?: () => Date;
  random?: () => number;
  onError?: (error: TraceBookError, events: readonly TraceBookEvent[]) => void;
}

export interface TraceOptions {
  input?: JsonValue;
  model?: TraceModel | null;
}

export interface TraceContext {
  decisionId: string;
  record(event: Omit<RecordEvent, 'decision_id'>): Promise<RecordReceipt>;
}

export interface TraceBookClient {
  record(event: RecordEvent): Promise<RecordReceipt>;
  withTrace<T>(decisionId: string, fn: (context: TraceContext) => T, opts?: TraceOptions): Promise<Awaited<T>>;
  flush(): Promise<void>;
  close(): Promise<void>;
  pending(): number;
}

interface QueueEntry {
  event: TraceBookEvent;
  resolve: (receipt: RecordReceipt) => void;
  reject: (error: TraceBookError) => void;
}

// The optional sleep override is for tests of retry timing.
interface InternalOptions extends TraceBookOptions {
  sleep?: (ms: number) => Promise<void>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return String(error);
}

function objectValue(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function readReceipts(body: Record<string, unknown>, batch: TraceBookEvent[]): RecordReceipt[] {
  if (!Array.isArray(body.results) || body.results.length !== batch.length) {
    throw new TraceBookError(200, 'invalid_response', 'Expected one receipt per event');
  }
  return body.results.map((value: unknown, index) => {
    const { idempotency_key, seq, duplicate } = objectValue(value);
    if (idempotency_key !== batch[index].idempotency_key ||
        typeof seq !== 'number' || !Number.isSafeInteger(seq) || typeof duplicate !== 'boolean') {
      throw new TraceBookError(200, 'invalid_response', 'Received an invalid event receipt');
    }
    return { seq, duplicate };
  });
}

function jsonResult(value: unknown): { result?: JsonValue } {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? {} : { result: JSON.parse(json) as JsonValue };
  } catch {
    return {};
  }
}

export function createTraceBook(options: InternalOptions): TraceBookClient {
  const {
    endpoint,
    keyId,
    secret,
    systemId,
    systemVersion,
    fetch: transport = globalThis.fetch.bind(globalThis),
    batchSize: requestedBatchSize = 50,
    flushIntervalMs = 1000,
    maxRetries = 5,
    baseDelayMs = 200,
    now = () => new Date(),
    random = Math.random,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onError,
  } = options;
  const batchSize = Math.max(1, Math.min(500, Math.floor(requestedBatchSize)));
  if (!Number.isFinite(requestedBatchSize)) throw new RangeError('batchSize must be finite');
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('maxRetries must be a non-negative integer');
  }

  const queue: QueueEntry[] = [];
  const counters = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let draining: Promise<void> | undefined;
  let outstanding = 0;
  let closed = false;

  async function sendBatch(events: TraceBookEvent[]): Promise<RecordReceipt[]> {
    const rawBody = JSON.stringify({ events });
    let attempt = 0;
    let staleRetried = false;
    let previousTimestamp: number | undefined;
    let previousClockSecond: number | undefined;

    for (;;) {
      const currentTimestamp = Math.floor(now().getTime() / 1000);
      // A retry can occur in the same second as its previous request.
      const timestamp = previousTimestamp !== undefined &&
        (currentTimestamp === previousClockSecond || currentTimestamp === previousTimestamp)
        ? previousTimestamp + 1
        : currentTimestamp;
      previousTimestamp = timestamp;
      previousClockSecond = currentTimestamp;
      const signature = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`);

      let failure: TraceBookError;
      let retryDelay: number | undefined;
      try {
        const response = await transport(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-TB-Key': keyId,
            'X-TB-Timestamp': String(timestamp),
            'X-TB-Signature': `v1=${signature}`,
          },
          body: rawBody,
        });
        const body = objectValue(await response.json().catch(() => undefined));
        if (response.status === 200) return readReceipts(body, events);

        failure = new TraceBookError(
          response.status,
          typeof body.error === 'string' ? body.error : 'http_error',
          typeof body.message === 'string' ? body.message : `TraceBook returned HTTP ${response.status}`,
          body.issues,
        );
        if (response.status === 401 && failure.code === 'stale_timestamp' && !staleRetried) {
          staleRetried = true;
          continue;
        }
        if (response.status === 429) {
          const header = response.headers.get('Retry-After')?.trim();
          if (header && /^\d+$/.test(header)) retryDelay = Number(header) * 1000;
        } else if (response.status < 500 || response.status >= 600) {
          throw failure;
        }
      } catch (error) {
        if (error instanceof TraceBookError) throw error;
        failure = new TraceBookError(undefined, 'network_error', errorMessage(error));
      }

      if (attempt >= maxRetries) throw failure;
      await sleep(retryDelay ?? random() * Math.min(10_000, baseDelayMs * 2 ** attempt));
      attempt += 1;
    }
  }

  function reportError(error: TraceBookError, events: TraceBookEvent[]): void {
    try {
      onError?.(error, events);
    } catch {
      // A notification callback must not interrupt the queue.
    }
  }

  async function deliver(batch: QueueEntry[]): Promise<void> {
    const events = batch.map(({ event }) => event);
    try {
      const receipts = await sendBatch(events);
      batch.forEach(({ resolve }, index) => resolve(receipts[index]));
    } catch (cause) {
      const error = cause instanceof TraceBookError
        ? cause
        : new TraceBookError(undefined, 'client_error', errorMessage(cause));
      for (const { reject } of batch) reject(error);
      reportError(error, events);
    } finally {
      outstanding -= batch.length;
    }
  }

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (draining) return draining;
    if (queue.length === 0) return Promise.resolve();

    draining = Promise.resolve().then(async () => {
      try {
        while (queue.length > 0) {
          await deliver(queue.splice(0, batchSize));
        }
      } finally {
        draining = undefined;
      }
    });
    return draining;
  }

  function enqueue(event: TraceBookEvent): Promise<RecordReceipt> {
    const receipt = new Promise<RecordReceipt>((resolve, reject) => {
      queue.push({ event, resolve, reject });
    });
    outstanding += 1;

    if (queue.length >= batchSize) {
      void flush();
    } else if (!draining && timer === undefined && flushIntervalMs > 0) {
      timer = setTimeout(() => void flush(), flushIntervalMs);
      (timer as typeof timer & { unref?: () => void }).unref?.();
    }
    return receipt;
  }

  function record(input: RecordEvent): Promise<RecordReceipt> {
    if (closed) return Promise.reject(new TraceBookError(undefined, 'closed', 'TraceBook is closed'));

    try {
      const { decision_id, kind, payload, actor = 'system', model = null } = input;
      const occurredAt = input.occurred_at ?? now();
      const counter = (counters.get(decision_id) ?? 0) + 1;
      const event: TraceBookEvent = {
        decision_id,
        kind,
        system_id: systemId,
        system_version: systemVersion,
        actor,
        model,
        payload,
        occurred_at: typeof occurredAt === 'string' ? occurredAt : occurredAt.toISOString(),
        idempotency_key: input.idempotency_key ?? `${decision_id}:${kind}:${counter}`,
      };
      // Snapshot caller-owned objects before queuing, so retries replay the original event.
      const json = JSON.stringify(event, (_key, value: unknown) => {
        if (value === undefined || typeof value === 'function' || typeof value === 'symbol' ||
            (typeof value === 'number' && !Number.isFinite(value))) {
          throw new TypeError('Expected JSON-compatible event fields');
        }
        return value;
      });
      const snapshot = JSON.parse(json) as TraceBookEvent;
      counters.set(decision_id, counter);
      return enqueue(snapshot);
    } catch (error) {
      return Promise.reject(new TraceBookError(undefined, 'invalid_event', errorMessage(error)));
    }
  }

  async function withTrace<T>(
    decisionId: string,
    fn: (context: TraceContext) => T,
    opts: TraceOptions = {},
  ): Promise<Awaited<T>> {
    const scopedRecord: TraceContext['record'] = (event) => record({ ...event, decision_id: decisionId });
    // The wrapper enqueues events around the call. Explicit record calls still return receipts.
    const trace = (event: Omit<RecordEvent, 'decision_id'>) => {
      void scopedRecord(event).catch((error: TraceBookError) => {
        if (error.code === 'closed' || error.code === 'invalid_event') reportError(error, []);
      });
    };

    if (opts.input !== undefined) trace({ kind: 'input', payload: opts.input });
    const startedAt = now();
    trace({ kind: 'model_call', model: opts.model, payload: { started_at: startedAt.toISOString() } });

    let result: Awaited<T>;
    try {
      result = await fn({ decisionId, record: scopedRecord });
    } catch (error) {
      trace({ kind: 'output', payload: { error: errorMessage(error), latency_ms: now().getTime() - startedAt.getTime() } });
      throw error;
    }
    trace({ kind: 'output', payload: { ...jsonResult(result), latency_ms: now().getTime() - startedAt.getTime() } });
    return result;
  }

  return {
    record,
    withTrace,
    flush,
    close() {
      closed = true;
      return flush();
    },
    pending: () => outstanding,
  };
}
