// Request authentication for /api/v1/events (lead-reviewed).
//   X-TB-Signature = 'v1=' + hex HMAC-SHA256(secret, `${X-TB-Timestamp}.${rawBody}`)
// Order matters: the signature is checked BEFORE the timestamp window, so an unauthenticated
// caller learns nothing beyond "unauthorized"; staleness is only reported for genuinely signed
// (i.e. replayed or clock-skewed) requests. Digests are compared with timingSafeEqual on
// fixed-length buffers, never with string equality.
import { createHmac, timingSafeEqual } from 'node:crypto';

const TIMESTAMP = /^\d{1,12}$/;
const SIGNATURE = /^v1=[0-9a-f]{64}$/;

function requestDigest(secret: string, timestamp: string | number, rawBody: string): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
}

export function signRequest(secret: string, timestamp: string | number, rawBody: string): string {
  return `v1=${requestDigest(secret, timestamp, rawBody).toString('hex')}`;
}

export type AuthFailureCode = 'stale_timestamp' | 'bad_signature' | 'malformed_signature';

export function verifyRequestSignature({
  secret,
  timestamp,
  signature,
  rawBody,
  nowMs,
  toleranceSec = 300,
}: {
  secret: string;
  timestamp: string;
  signature: string;
  rawBody: string;
  nowMs: number;
  toleranceSec?: number;
}): { ok: true } | { ok: false; code: AuthFailureCode } {
  if (!TIMESTAMP.test(timestamp) || !SIGNATURE.test(signature)) return { ok: false, code: 'malformed_signature' };
  const expected = requestDigest(secret, timestamp, rawBody);
  const supplied = Buffer.from(signature.slice(3), 'hex'); // 32 bytes, guaranteed by SIGNATURE
  if (!timingSafeEqual(expected, supplied)) return { ok: false, code: 'bad_signature' };
  if (Math.abs(nowMs - Number(timestamp) * 1000) > toleranceSec * 1000) return { ok: false, code: 'stale_timestamp' };
  return { ok: true };
}

/** Same work as a real check, for unknown key ids, so response timing doesn't reveal valid keys. */
export function burnVerification(timestamp: string, signature: string, rawBody: string): void {
  const supplied = Buffer.alloc(32);
  if (SIGNATURE.test(signature)) Buffer.from(signature.slice(3), 'hex').copy(supplied);
  timingSafeEqual(requestDigest('tracebook-unknown-key', timestamp, rawBody), supplied);
}
