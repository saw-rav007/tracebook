import { codeBlockClass, panelClass, sectionTitleClass, titleClass } from '@/components/viewer-ui';

const quickStart = `import { createTraceBook } from '@tracebook/sdk';

const tracebook = createTraceBook({
  endpoint: 'http://localhost:3103/api/v1/events',
  keyId: process.env.TRACEBOOK_KEY_ID!,
  secret: process.env.TRACEBOOK_HMAC_SECRET!,
  systemId: 'northbeam-ap-intake',
  systemVersion: '1.0.0',
});

const recorded = tracebook.record({
  decision_id: 'example-disclosure',
  kind: 'disclosure',
  payload: { message: 'An AI assistant proposed these fields.' },
});
const [receipt] = await Promise.all([recorded, tracebook.flush()]);

const proposal = await tracebook.withTrace(
  'example-invoice',
  async () => ({ recommendation: 'review' }),
  {
    input: { synthetic: true },
    model: { provider: 'mock', name: 'extractor', version: '1', params: {} },
  },
);

await tracebook.close();`;

const eventFields = [
  ['decision_id', 'Trace identifier shared by all events in a decision.'],
  ['tenant_id', 'Tenant resolved from the authenticated key at ingest.'],
  ['system_id', 'Identifier for the system emitting the event.'],
  ['system_version', 'Version of the emitting system.'],
  ['kind', 'One of input, retrieval, model_call, tool_call, output, human_review, or disclosure.'],
  ['actor', 'system, user:<pseudonym>, or reviewer:<pseudonym>.'],
  ['model', 'Null or an object containing provider, name, version, and params.'],
  ['payload', 'JSON data, redacted by the service before storage.'],
  ['payload_sha256', 'Tenant-salted digest of the original payload, computed by ingest.'],
  ['occurred_at', 'When the event happened, as an ISO 8601 timestamp with timezone.'],
  ['idempotency_key', 'Stable, tenant-scoped key identifying a logical event.'],
  ['seq', 'Server-assigned sequence number within the tenant.'],
  ['received_at', 'Server receive timestamp, stored outside the chained content.'],
  ['prev_hash', 'Previous chain hash, or 32 zero bytes at genesis.'],
  ['hash', 'SHA-256 hash linking this event to the previous event.'],
] as const;

const mapping = [
  ['Article 12', 'High-risk AI systems must support automatic event logging over their lifetime for traceability appropriate to their intended purpose.',
    'The SDK records inputs, retrievals, model and tool calls, and outputs with their system, model and time metadata. Verify the chain and checkpoints with the pack verifier.'],
  ['Article 26(6)', 'Deployers keep automatically generated high-risk system logs under their control for an appropriate period of at least six months, unless other applicable law provides otherwise.',
    'The signed pack preserves a verifiable log range. Retention is an operational control. Keep the database or packs for the applicable period and rerun verification when needed.'],
  ['Article 50', 'People interacting directly with an AI system are informed where required. The transparency obligations apply from 2 August 2026.',
    'Filter events.jsonl for disclosure events to see when an AI-assisted interaction was disclosed.'],
  ['Article 14 (context)', 'High-risk systems require human oversight measures.',
    'Filter for human_review events to see reviewer pseudonyms and any before-and-after values.'],
] as const;

const cell = 'px-3 py-3 align-top [overflow-wrap:anywhere]';

export default function DocsPage() {
  return (
    <div className="space-y-7">
      <header className="space-y-2">
        <h1 className={titleClass}>Documentation</h1>
        <p className="text-muted">Record signed events, inspect the v1 schema, and understand the evidence in an export.</p>
      </header>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>SDK quick start</h2>
        <p>Use <code>@tracebook/sdk</code> in a server-side application. The SDK supports Node.js 18 and newer or an edge runtime with Fetch and Web Crypto. On Node.js 18, enable <code className="[overflow-wrap:anywhere]">--experimental-global-webcrypto</code> if needed.</p>
        <pre className={codeBlockClass}><code>{quickStart}</code></pre>
        <p className="text-sm text-muted"><code>record</code> resolves with the ingest receipt. <code>withTrace</code> queues input, model call and output events around the callback. <code>close</code> flushes queued events before shutdown.</p>
      </section>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>Signed ingest</h2>
        <p>Send a single event or a batch of up to 500 events to <code>POST /api/v1/events</code>.</p>
        <dl className="space-y-3">
          <div><dt><code>X-TB-Key</code></dt><dd className="text-muted">Tenant API key ID.</dd></div>
          <div><dt><code>X-TB-Timestamp</code></dt><dd className="text-muted">Unix timestamp in seconds, within 300 seconds of the server clock.</dd></div>
          <div><dt><code>X-TB-Signature</code></dt><dd className="text-muted">The prefix <code>v1=</code> followed by the lowercase hex HMAC-SHA256 digest of the timestamp, a literal period, and the raw request body, using the tenant secret.</dd></div>
        </dl>
        <p>Reuse the same idempotency key on retries. A repeated key returns the stored sequence number. The SDK generates keys in <code className="[overflow-wrap:anywhere]">decision_id:kind:counter</code> form unless you supply one.</p>
      </section>
      <section className={`${panelClass} space-y-4`}>
        <h2 id="event-schema" className={sectionTitleClass}>Event schema (v1)</h2>
        <table aria-labelledby="event-schema" className="w-full table-fixed text-left text-sm">
          <thead className="border-b border-line bg-canvas">
            <tr><th className={`${cell} w-2/5 sm:w-1/3`} scope="col">Field</th><th className={cell} scope="col">Meaning</th></tr>
          </thead>
          <tbody className="divide-y divide-line">
            {eventFields.map(([field, meaning]) => (
              <tr key={field}><th scope="row" className={`${cell} font-medium`}><code>{field}</code></th><td className={cell}>{meaning}</td></tr>
            ))}
          </tbody>
        </table>
        <p>Ingest redacts email addresses, phone numbers and IBAN-like strings by default. Tenant rules can extend redaction. The raw payload is never stored.</p>
        <p>The <code>payload_sha256</code> field is SHA-256 of the tenant salt, a zero byte, and the original payload canonicalized with JCS. With the original payload and salt, a holder can check it against the digest.</p>
      </section>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>Hash chain and checkpoints</h2>
        <pre className={codeBlockClass}><code>{'hashₙ = SHA-256(prev_hash || JCS(event_contentₙ))\ncheckpoint.signature = Ed25519(JCS({ tenant_id, seq, head_hash_hex, signed_at, key_id }))'}</code></pre>
        <p>
          JCS is the JSON Canonicalization Scheme. Event content contains <code>tenant_id</code>, <code>seq</code>, <code>decision_id</code>,
          <code> system_id</code>, <code>system_version</code>, <code>kind</code>, <code>actor</code>, <code>model</code>, <code>payload</code>,
          <code> payload_sha256</code>, <code>occurred_at</code>, and <code>idempotency_key</code>. The first event uses a previous hash of 32 zero bytes.
        </p>
        <p>Verification recomputes each hash, checks the checkpoint signatures, and compares each signed head with the hash at its sequence.</p>
      </section>
      <section className={`${panelClass} space-y-4`}>
        <h2 id="act-mapping" className={sectionTitleClass}>EU AI Act evidence mapping</h2>
        <p className="text-muted">Not legal advice. TraceBook helps produce evidence. Compliance depends on the system, its use, and applicable law.</p>
        <table aria-labelledby="act-mapping" className="w-full table-fixed text-left text-sm">
          <thead className="border-b border-line bg-canvas">
            <tr><th scope="col" className={`${cell} w-1/4`}>Article</th><th scope="col" className={cell}>Requirement and evidence</th></tr>
          </thead>
          <tbody className="divide-y divide-line">
            {mapping.map(([article, requirement, evidence]) => (
              <tr key={article}>
                <th scope="row" className={`${cell} font-medium`}>{article}</th>
                <td className={`${cell} space-y-2`}><p>{requirement}</p><p className="text-muted">{evidence}</p></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
