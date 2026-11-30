/**
 * RFC 8785 JSON Canonicalization Scheme (JCS).
 *
 * - Object members sorted by key, comparing UTF-16 code units (plain JS string compare).
 * - Strings escaped exactly as ECMAScript JSON.stringify does (RFC 8785 §3.2.2.2).
 * - Numbers serialised with the ECMAScript Number-to-String algorithm (RFC 8785 §3.2.2.3).
 * - No whitespace.
 *
 * Strict by design: anything that is not I-JSON (RFC 7493) throws instead of being silently
 * dropped or coerced, because a hash input that quietly changes shape is an integrity bug.
 * Rejected: undefined, functions, symbols, bigint, NaN/Infinity, lone surrogates, non-plain
 * objects (Date, Map, class instances), sparse array holes, cycles.
 *
 * The evidence pack's standalone verify.mjs carries a copy of this algorithm;
 * tests/canonical.test.ts checks both agree.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

export class CanonicalizationError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(`${message} at ${path}`);
    this.name = 'CanonicalizationError';
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serializeString(s: string, path: string): string {
  if (LONE_SURROGATE.test(s)) throw new CanonicalizationError('lone surrogate in string', path);
  return JSON.stringify(s);
}

function serializeNumber(n: number, path: string): string {
  if (!Number.isFinite(n)) throw new CanonicalizationError('non-finite number', path);
  // ECMAScript Number::toString; -0 becomes "0" as RFC 8785 requires.
  return Object.is(n, -0) ? '0' : String(n);
}

function serialize(v: unknown, path: string, out: string[], seen: Set<object>): void {
  if (v === null) {
    out.push('null');
    return;
  }
  switch (typeof v) {
    case 'boolean':
      out.push(v ? 'true' : 'false');
      return;
    case 'number':
      out.push(serializeNumber(v, path));
      return;
    case 'string':
      out.push(serializeString(v, path));
      return;
    case 'object':
      break;
    default:
      throw new CanonicalizationError(`unsupported type ${typeof v}`, path);
  }
  const obj = v as object;
  if (seen.has(obj)) throw new CanonicalizationError('cycle', path);
  seen.add(obj);
  if (Array.isArray(obj)) {
    out.push('[');
    for (let i = 0; i < obj.length; i++) {
      if (!(i in obj)) throw new CanonicalizationError('sparse array', `${path}[${i}]`);
      if (i) out.push(',');
      serialize(obj[i], `${path}[${i}]`, out, seen);
    }
    out.push(']');
  } else {
    const proto: unknown = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalizationError('non-plain object', path);
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).sort(); // default sort compares UTF-16 code units
    out.push('{');
    keys.forEach((k, i) => {
      if (i) out.push(',');
      out.push(serializeString(k, `${path}.<key>`), ':');
      serialize(rec[k], `${path}.${k}`, out, seen);
    });
    out.push('}');
  }
  seen.delete(obj);
}

/** Canonical JSON text (RFC 8785). */
export function canonicalize(value: unknown): string {
  const out: string[] = [];
  serialize(value, '$', out, new Set());
  return out.join('');
}

const encoder = new TextEncoder();

/** Canonical JSON as UTF-8 bytes: the form that gets hashed and signed. */
export function canonicalBytes(value: unknown): Uint8Array {
  return encoder.encode(canonicalize(value));
}
