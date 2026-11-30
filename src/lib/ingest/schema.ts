import { z } from 'zod';
import type { JsonValue } from '@/lib/canonical';
import { EVENT_KINDS } from '@/lib/chain/core';

const identifier = /^[A-Za-z0-9._:-]+$/;
const safeString = (value: string) =>
  !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isJson(value: unknown, depth = 0): value is JsonValue {
  if (depth > 16) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return safeString(value);
  if (Array.isArray(value)) return Array.from(value).every((item) => isJson(item, depth + 1));
  return isRecord(value)
    && Object.entries(value).every(([key, item]) => safeString(key) && isJson(item, depth + 1));
}

const payloadSchema = z.custom<JsonValue>(
  (value) => isJson(value) && Buffer.byteLength(JSON.stringify(value)) <= 32_768,
  'Expected a JSON payload at most 16 levels deep and 32768 bytes, with valid Unicode and no NUL characters',
);

const modelString = (max: number) => z.string().min(1).max(max).refine(safeString, 'Invalid text');
const modelParam = z.union([z.string().refine(safeString), z.number(), z.boolean(), z.null()]);
const modelParamsSchema = z.custom<Record<string, z.output<typeof modelParam>>>(
  // Validate without copying keys into a plain object, which would discard "__proto__".
  (value) => isRecord(value) && Object.entries(value).every(([key, item]) =>
    safeString(key) && modelParam.safeParse(item).success),
  'Expected model parameters with valid text keys and scalar values',
);

const modelSchema = z.strictObject({
  provider: modelString(32),
  name: modelString(64),
  version: modelString(32),
  params: modelParamsSchema.default({}),
});

export const eventInputSchema = z.strictObject({
  decision_id: z.string().min(1).max(128).regex(identifier),
  kind: z.enum(EVENT_KINDS),
  system_id: z.string().min(1).max(64).regex(identifier),
  system_version: z.string().min(1).max(32).regex(/^[A-Za-z0-9._+-]+$/),
  actor: z.string().min(1).max(128).regex(/^(system|user:[A-Za-z0-9._-]+|reviewer:[A-Za-z0-9._-]+)$/),
  model: modelSchema.nullable().default(null),
  payload: payloadSchema,
  occurred_at: z.iso.datetime({ offset: true }).refine((value) => {
    const localYear = Number(value.slice(0, 4));
    const utcYear = new Date(value).getUTCFullYear();
    return localYear >= 2000 && localYear <= 2100 && utcYear >= 2000 && utcYear <= 2100;
  }, 'Expected a datetime between years 2000 and 2100').transform((value) => new Date(value).toISOString()),
  idempotency_key: z.string().min(1).max(200).regex(identifier),
});

export const ingestBodySchema = z.union([
  eventInputSchema,
  z.strictObject({ events: z.array(eventInputSchema).min(1).max(500) }),
]);

export type EventInput = z.output<typeof eventInputSchema>;

export function normalizeBody(parsed: z.output<typeof ingestBodySchema>): EventInput[] {
  return 'events' in parsed ? parsed.events : [parsed];
}

function formatIssue(issue: z.core.$ZodIssue): { path: string; message: string } {
  // Unknown field names can contain submitted text. Record validation reports only its schema path.
  return {
    path: issue.path.join('.') || '$',
    message: issue.code === 'unrecognized_keys' ? 'Unexpected field' : issue.message,
  };
}

export function formatIssues(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.flatMap((issue) => {
    if (issue.code !== 'invalid_union' || issue.path.length !== 0) return [formatIssue(issue)];
    const [single, batch] = issue.errors;
    const isBatch = single?.some((entry) => entry.code === 'unrecognized_keys' && entry.keys.includes('events'));
    return (isBatch ? batch : single)?.map(formatIssue) ?? [];
  });
}
