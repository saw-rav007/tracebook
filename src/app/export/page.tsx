import { buttonClass, codeBlockClass, DateFields, panelClass, sectionTitleClass, titleClass } from '@/components/viewer-ui';
import { getSigningKey } from '@/lib/keys';

const files = [
  ['events.jsonl', 'Canonical, redacted events in sequence order.'],
  ['checkpoints.json', 'Signed checkpoints covering sequence positions in the export.'],
  ['public-keys.json', 'Public signing keys for checking signatures.'],
  ['manifest.json', 'Signed record of the range, counts, chain hashes, and file digests.'],
  ['MAPPING.md', 'Evidence mapping for the EU AI Act and the limits of what the pack proves.'],
  ['verify.mjs', 'Standalone verification script.'],
] as const;

export default function ExportPage() {
  const keyId = process.env.TRACEBOOK_SIGNING_KEY ? getSigningKey().keyId : null;
  return (
    <div className="space-y-7">
      <header className="space-y-2">
        <h1 className={titleClass}>Export evidence</h1>
        <p className="max-w-2xl text-muted">Download a signed evidence pack from the synthetic Northbeam Supplies decision log.</p>
      </header>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>Choose a date range</h2>
        <p id="export-date-help" className="text-sm text-muted">
          Dates use server receive time in UTC. The To date includes the entire selected day. Leave either date blank for an open range.
        </p>
        <form method="get" action="/api/export" aria-describedby="export-date-help" className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2"><DateFields /></div>
          <button className={buttonClass} type="submit">Download evidence ZIP</button>
        </form>
      </section>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>Pack contents</h2>
        <dl className="divide-y divide-line text-sm">
          {files.map(([name, description]) => (
            <div className="grid gap-1 py-3 sm:grid-cols-[12rem_1fr]" key={name}>
              <dt><code>{name}</code></dt>
              <dd className="text-muted">{description}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>Verify offline</h2>
        <p>Extract <code>verify.mjs</code> and run it against the original ZIP with Node.js 18 or newer. It works offline with no packages to install.</p>
        <p>Signing key ID to pin <strong className="tabular-nums">{keyId ?? 'Unavailable until a signing key is configured'}</strong>.</p>
        <pre className={codeBlockClass}><code>{`node verify.mjs <file>.zip --expect-key ${keyId ?? '<key id>'}`}</code></pre>
        <p className="text-muted">Replace <code>&lt;file&gt;.zip</code> with the ZIP path. Obtain the key ID separately from the pack. Any one-byte change makes verification fail.</p>
      </section>
    </div>
  );
}
