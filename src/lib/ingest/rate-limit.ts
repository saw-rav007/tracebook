const MAX_KEYS = 10_000;

export interface RateLimiter {
  take(key: string, nowMs: number): { ok: boolean; retryAfterSec: number };
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function createRateLimiter({
  ratePerSec = positiveNumber(process.env.INGEST_RATE_PER_SEC, 200),
  burst = positiveNumber(process.env.INGEST_BURST, 400),
}: { ratePerSec?: number; burst?: number } = {}): RateLimiter {
  if (!Number.isFinite(ratePerSec) || ratePerSec <= 0 || !Number.isFinite(burst) || burst < 1) {
    throw new RangeError('Ingest rate must be positive and burst must be at least one');
  }
  const buckets = new Map<string, { tokens: number; updatedAt: number }>();

  return {
    take(key, nowMs) {
      const bucket = buckets.get(key) ?? { tokens: burst, updatedAt: nowMs };
      const updatedAt = Math.max(nowMs, bucket.updatedAt);
      const tokens = Math.min(burst, bucket.tokens + (updatedAt - bucket.updatedAt) * ratePerSec / 1000);
      const ok = tokens >= 1;
      buckets.delete(key);
      buckets.set(key, { tokens: ok ? tokens - 1 : tokens, updatedAt });
      if (buckets.size > MAX_KEYS) buckets.delete(buckets.keys().next().value!);
      return { ok, retryAfterSec: ok ? 0 : Math.ceil((1 - tokens) / ratePerSec) };
    },
  };
}
