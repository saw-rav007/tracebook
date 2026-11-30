import { z } from 'zod';
import { canonicalize, type JsonValue } from '@/lib/canonical';

interface RedactionRule {
  name: string;
  pattern: RegExp;
}

const tenantRulesSchema = z.array(z.strictObject({
  name: z.string().regex(/^[a-z0-9_]{1,32}$/),
  pattern: z.string().max(200),
  flags: z.string().regex(/^[gimsu]*$/).optional(),
}));

// Each repeated branch starts with a distinct character class, and digits stop at a separator.
// eslint-disable-next-line security/detect-unsafe-regex
const phone = /(?<![\w+@-])\+?(?:\(\d+\)|\d+)(?:[ .-]+(?:\(\d+\)|\d+)|\(\d+\)|(?<=\))\d+)*(?![\w@-])/g;
// Identifiers are never redacted: ISO dates, UUIDs (also prefixed, e.g. apr_<uuid>) and hex digests
// of 32+ chars. Without this, a UUID's last segment like 'fa39c0b1d2e4' matched the IBAN rule. Every alternative has a fixed or single-class repeat.
// eslint-disable-next-line security/detect-unsafe-regex
const dateOrUuid = /((?<![0-9a-z])\d{4}-\d{2}-\d{2}(?![0-9a-z])|(?<![0-9a-f])(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32,})(?![0-9a-f]))/i;

export const defaultRules: readonly RedactionRule[] = [
  // Start each scan at the beginning of a local-part run.
  { name: 'email', pattern: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  // IBAN groups have fixed widths and a bounded repeat count.
  // eslint-disable-next-line security/detect-unsafe-regex
  { name: 'iban', pattern: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/gi },
  { name: 'phone', pattern: phone },
];

const tenantRuleCache = new Map<string, { config: string; rules: readonly RedactionRule[] }>();

export function getTenantRules(tenantId: string, input: unknown): readonly RedactionRule[] {
  const validated = tenantRulesSchema.parse(input);
  // JSONB can reorder rule properties when it reads back the stored configuration.
  const config = canonicalize(validated.map(({ name, pattern, flags = '' }) => [name, pattern, flags]));
  const cached = tenantRuleCache.get(tenantId);
  if (cached && cached.config === config) return cached.rules;

  const rules = validated.map(({ name, pattern, flags = '' }) => {
    try {
      // eslint-disable-next-line security/detect-non-literal-regexp -- Tenant configuration defines the pattern.
      return { name, pattern: new RegExp(pattern, flags.includes('g') ? flags : flags + 'g') };
    } catch {
      throw new Error('Invalid tenant redaction pattern or flags');
    }
  });
  tenantRuleCache.set(tenantId, { config, rules });
  return rules;
}

export function redactPayload(value: JsonValue, rules: readonly RedactionRule[] = defaultRules): {
  value: JsonValue;
  counts: Record<string, number>;
} {
  const counts = new Map<string, number>();

  function redactString(value: string): string {
    for (const rule of rules) {
      const replace = (match: string) => {
        if (rule.pattern === phone) {
          const digits = match.replace(/\D/g, '').length;
          if (digits < 9 || digits > 15) return match;
        }
        counts.set(rule.name, (counts.get(rule.name) ?? 0) + 1);
        return `[REDACTED:${rule.name}]`;
      };
      value = value.split(dateOrUuid).map((part, index) => index % 2 === 0 ? part.replace(rule.pattern, replace) : part).join('');
    }
    return value;
  }

  function walk(value: JsonValue): JsonValue {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const entries = new Map<string, JsonValue>();
    const suffixes = new Map<string, number>();
    for (const [key, item] of Object.entries(value)) {
      const redacted = redactString(key);
      // Different source keys may produce the same token. Preserve both values.
      let unique = redacted;
      if (entries.has(unique)) {
        let suffix = suffixes.get(redacted) ?? 2;
        do {
          unique = `${redacted}#${suffix++}`;
        } while (entries.has(unique));
        suffixes.set(redacted, suffix);
      }
      entries.set(unique, walk(item));
    }
    return Object.fromEntries(entries);
  }

  return { value: walk(value), counts: Object.fromEntries(counts) };
}
