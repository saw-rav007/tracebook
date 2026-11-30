import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { canonicalBytes } from '@/lib/canonical';
import { checkpointHead, readEvents, verifyStoredChain } from '@/lib/chain/store';
import { defaultRules, getTenantRules, redactPayload } from '@/lib/ingest/redact';
import { ensureTenant } from '@/lib/tenants';
import { freshIngest, ingestEvent } from './helpers';

describe('payload redaction', () => {
  it.each([
    ['buyer@example.test', '[REDACTED:email]', { email: 1 }],
    ['Contact A.B+tag@sub.example.test.', 'Contact [REDACTED:email].', { email: 1 }],
    ['a@example.test, b@example.test', '[REDACTED:email], [REDACTED:email]', { email: 2 }],
    ['+44 20 7946 0958', '[REDACTED:phone]', { phone: 1 }],
    ['(555) 010-0199', '[REDACTED:phone]', { phone: 1 }],
    ['0151 496 0123', '[REDACTED:phone]', { phone: 1 }],
    ['call 202.555.0137.', 'call [REDACTED:phone].', { phone: 1 }],
    ['call +44(20)7946-0958', 'call [REDACTED:phone]', { phone: 1 }],
    ['123456789', '[REDACTED:phone]', { phone: 1 }],
    ['123456789012345', '[REDACTED:phone]', { phone: 1 }],
    ['GB82 WEST 1234 5698 7654 32', '[REDACTED:iban]', { iban: 1 }],
    ['DE89370400440532013000', '[REDACTED:iban]', { iban: 1 }],
    ['de89370400440532013000', '[REDACTED:iban]', { iban: 1 }],
    ['2026-11-30', '2026-11-30', {}],
    ['as of 2026-11-30.', 'as of 2026-11-30.', {}],
    ['2026-11-30 0151 496 0123', '2026-11-30 [REDACTED:phone]', { phone: 1 }],
    ['0151 496 0123 2026-11-30', '[REDACTED:phone] 2026-11-30', { phone: 1 }],
    ['apr_3f2a91c4-77d0-4c1e-9b2a-fa39c0b1d2e4', 'apr_3f2a91c4-77d0-4c1e-9b2a-fa39c0b1d2e4', {}],
    ['attempt fa39c0b1-0000-4000-8000-de8912345678 ok', 'attempt fa39c0b1-0000-4000-8000-de8912345678 ok', {}],
    ['ab12' + '0123456789'.repeat(6), 'ab12' + '0123456789'.repeat(6), {}],
    ['sha 4913520387aa' + 'c'.repeat(52), 'sha 4913520387aa' + 'c'.repeat(52), {}],
    ['apr_x DE89370400440532013000', 'apr_x [REDACTED:iban]', { iban: 1 }],
    ['12000', '12000', {}],
    ['loan amount 25000 EUR', 'loan amount 25000 EUR', {}],
    ['12345678', '12345678', {}],
    ['1234567890123456', '1234567890123456', {}],
    ['550e8400-e29b-41d4-a716-446655440000', '550e8400-e29b-41d4-a716-446655440000', {}],
    ['12345678-1234-1234-1234-123456789012', '12345678-1234-1234-1234-123456789012', {}],
    ['already [REDACTED:email]', 'already [REDACTED:email]', {}],
  ] as const)('redacts configured patterns in %j', (input, value, counts) => {
    expect(redactPayload(input)).toEqual({ value, counts });
  });

  it('redacts nested values and object keys without mutating the input', () => {
    const input = Object.freeze({
      'map:buyer@example.test': Object.freeze([Object.freeze({ phone: '(555) 010-0199' }), 12000, null, true]),
    });
    const original = JSON.stringify(input);
    expect(redactPayload(JSON.parse(original))).toEqual({
      value: { 'map:[REDACTED:email]': [{ phone: '[REDACTED:phone]' }, 12000, null, true] },
      counts: { email: 1, phone: 1 },
    });
    const mutable = JSON.parse(original);
    expect(redactPayload(mutable).value).not.toBe(mutable);
    expect(JSON.stringify(mutable)).toBe(original);
  });

  it('preserves values when two keys become the same token', () => {
    const result = redactPayload({ 'a@example.test': 1, 'b@example.test': 2 });
    expect(result).toEqual({
      value: { '[REDACTED:email]': 1, '[REDACTED:email]#2': 2 }, counts: { email: 2 },
    });
  });

  it('uses cached tenant rules and applies them to every match', () => {
    const config = [{ name: 'reference', pattern: 'ref-\\d+', flags: 'i' }];
    const rules = getTenantRules('custom-test', config);
    expect(getTenantRules('custom-test', [{ flags: 'i', pattern: 'ref-\\d+', name: 'reference' }])).toBe(rules);
    expect(redactPayload('REF-123 ref-456 a@example.test', [...defaultRules, ...rules])).toEqual({
      value: '[REDACTED:reference] [REDACTED:reference] [REDACTED:email]',
      counts: { reference: 2, email: 1 },
    });
  });

  it.each([
    { name: 'BAD', pattern: 'x' },
    { name: 'test', pattern: 'x'.repeat(201) },
    { name: 'test', pattern: 'x', flags: 'y' },
    { name: 'test', pattern: 'x', flags: 'ii' },
    { name: 'test', pattern: '[' },
  ])('rejects invalid tenant rules at configuration time', async (rule) => {
    const execute = () => Promise.reject(new Error('unexpected INSERT'));
    await expect(ensureTenant({ execute }, {
      id: 'invalid-config', name: 'Invalid config fixture', api_key_id: 'invalid-config',
      hmac_secret_ref: 'env:INGEST_FIXTURE_SECRET', hash_salt: 'salt', redaction_rules: [rule],
    })).rejects.toThrow(/Invalid|Too big/);
  });
});

it('stores only redacted payloads and hashes salted canonical bytes of the original', async () => {
  const fixture = await freshIngest({ redactionRules: [{ name: 'reference', pattern: 'REF-\\d+' }] });
  try {
    const original = {
      sender: 'buyer@example.test',
      details: [{ phone: '+44 20 7946 0958', iban: 'GB82 WEST 1234 5698 7654 32' }],
      'agent@example.test': 'REF-321',
    };
    const response = await fixture.send(ingestEvent({ payload: original }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accepted: 1, redactions: 5 });
    const expectedHash = createHash('sha256')
      .update(Buffer.concat([Buffer.from(fixture.salt), Buffer.from([0]), canonicalBytes(original)]))
      .digest('hex');
    expect(await readEvents(fixture.db, fixture.tenantId)).toMatchObject([{
      payload: {
        sender: '[REDACTED:email]',
        details: [{ phone: '[REDACTED:phone]', iban: '[REDACTED:iban]' }],
        '[REDACTED:email]': '[REDACTED:reference]',
      },
      payload_sha256: expectedHash,
    }]);
    await checkpointHead(fixture.db, fixture.tenantId, fixture.key);
    expect(await verifyStoredChain(fixture.db, fixture.tenantId)).toMatchObject({ ok: true, checkpointsChecked: 1 });
    const dump = await fixture.db.execute(sql`
      SELECT row_to_json(e)::text AS row FROM events e
      UNION ALL SELECT row_to_json(c)::text FROM checkpoints c
      UNION ALL SELECT row_to_json(t)::text FROM tenants t
      UNION ALL SELECT row_to_json(k)::text FROM signing_keys k
    `);
    const stored = JSON.stringify(dump);
    for (const pii of [
      original.sender, original.details[0].phone, original.details[0].iban, 'agent@example.test', 'REF-321',
    ]) {
      expect(stored).not.toContain(pii);
    }
  } finally {
    await fixture.close();
  }
});
