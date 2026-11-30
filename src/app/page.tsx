import Link from 'next/link';
import type { ReactNode } from 'react';
import { buttonClass, linkClass, panelClass, sectionTitleClass } from '@/components/viewer-ui';
import { readProof } from '@/lib/proof';

const proofRows = [
  ['tamperDetected', 'Tamper cases detected', 'Seeded tamper suite against the chain verifier.'],
  ['checkpointForgeryDetected', 'Checkpoint forgeries detected', 'Tamper suite using checkpoints with invalid signatures.'],
  ['exportVerifies', 'Export verifies offline', 'Standalone verifier run against a signed evidence pack.'],
  ['ingestEventsPerSec', 'Ingest throughput', 'Batched ingest benchmark in events per second.'],
  ['ingestP95Ms', 'Ingest p95 latency', 'Single-event ingest benchmark in milliseconds.'],
] as const;

function Measure({ label, value, method }: { label: string; value?: ReactNode; method: string }) {
  return (
    <div className={panelClass}>
      <dt className="text-sm font-medium text-muted">{label}</dt>
      <dd className="mt-2 break-words text-lg font-semibold tabular-nums">{value ?? 'not measured yet'}</dd>
      <dd className="mt-2 text-sm text-muted">{method}</dd>
    </div>
  );
}

export default async function HomePage() {
  const proof = await readProof();
  const domain = proof?.domain;
  const lighthouse = proof?.lighthouse;

  function value(key: string, denominator?: string) {
    const metric = domain?.[key];
    if (!metric) return undefined;
    if (typeof metric.value === 'boolean') return metric.value ? 'Yes' : 'No';
    const total = denominator && domain?.[denominator]?.value;
    if (typeof metric.value === 'number' && typeof total === 'number') return `${metric.value} of ${total}`;
    const unit = metric.unit === 'count' || metric.unit === 'boolean' ? '' : metric.unit;
    return unit ? `${metric.value} ${unit}` : String(metric.value);
  }

  const invalidPostings = typeof domain?.invalidPostingsCommitted?.value === 'number'
    && typeof domain?.invalidScenariosTested?.value === 'number'
    ? value('invalidPostingsCommitted', 'invalidScenariosTested')
    : undefined;

  return (
    <div className="space-y-10">
      <header className="space-y-5">
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight sm:text-5xl">
          A tamper-evident log for AI decisions
        </h1>
        <p className="max-w-2xl text-lg leading-relaxed text-muted">
          TraceBook records what an AI system received, what the model proposed, and what application code and reviewers did next.
        </p>
        <p className="max-w-3xl leading-relaxed">
          The EU AI Act calls for automatic logging in high-risk systems under Article 12 and at least six months
          of retention for logs under deployer control under Article 26(6), subject to applicable law.
          Article 50 transparency obligations for AI interactions apply from 2 August 2026.
          Ordinary application logs are mutable.
        </p>
        <nav aria-label="Explore TraceBook" className="flex flex-wrap gap-3">
          <Link prefetch={false} className={buttonClass} href="/demo">Run the invoice demo</Link>
          <Link prefetch={false} className={buttonClass} href="/review">Open review queue</Link>
          <Link prefetch={false} className={buttonClass} href="/integrity">Verify the chain</Link>
          <Link prefetch={false} className={buttonClass} href="/export">Export evidence</Link>
        </nav>
      </header>
      <section className={`${panelClass} space-y-4`} aria-labelledby="start-here">
        <h2 id="start-here" className={sectionTitleClass}>Start here: try it in 60 seconds</h2>
        <p className="max-w-3xl leading-relaxed">
          An AI assistant reads supplier invoices and proposes payments. If something goes wrong, can anyone prove
          what it did? Ordinary logs can be quietly edited.
        </p>
        <ol className="list-decimal space-y-2 pl-6">
          <li><Link prefetch={false} className={linkClass} href="/demo">Watch the agent process an invoice</Link></li>
          <li><Link prefetch={false} className={linkClass} href="/decisions">Open an invoice&apos;s decision trail</Link></li>
          <li><Link prefetch={false} className={linkClass} href="/integrity">Try tampering and watch the chain break</Link></li>
        </ol>
        <p className="font-medium">What to notice</p>
        <ul className="list-disc space-y-2 pl-6">
          <li>Each decision shows the invoice it received, what the AI proposed, what the checks found, who approved it, and what was posted.</li>
          <li>The tamper test names the exact first altered record.</li>
          {invalidPostings && <li>{invalidPostings} invalid invoices were posted in the test.</li>}
        </ul>
      </section>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>How it works</h2>
        <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" role="list">
          {['SDK records events', 'Ingest authenticates signed requests', 'Hash chain and signed checkpoints preserve order', 'Evidence pack verifies offline'].map((step) => (
            <li className="border-l border-accent pl-3 font-medium" key={step}>{step}</li>
          ))}
        </ol>
      </section>
      <section className="space-y-4">
        <h2 className={sectionTitleClass}>Verification and performance</h2>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {proofRows.map(([key, label, method]) => (
            <Measure key={key} label={label} value={value(key, key === 'tamperDetected' ? 'tamperCases' : undefined)}
              method={domain?.[key]?.method ?? method} />
          ))}
          <Measure label="Lighthouse mobile"
            value={lighthouse && `Performance ${lighthouse.mobile.performance} · Accessibility ${lighthouse.mobile.accessibility}`}
            method={lighthouse ? `Median of ${lighthouse.runs} simulated mobile runs.` : 'Median of simulated mobile runs.'} />
          {domain?.undetectableWindowCases && (
            <Measure label="Known-limit window cases (expected undetected)" value={value('undetectableWindowCases')}
              method={domain.undetectableWindowCases.method} />
          )}
        </dl>
      </section>
      <section className="space-y-4">
        <h2 className={sectionTitleClass}>Invoice-agent scorecard</h2>
        <dl className="grid gap-3 sm:grid-cols-2">
          <Measure label="Invalid postings committed" value={value('invalidPostingsCommitted', 'invalidScenariosTested')}
            method={domain?.invalidPostingsCommitted?.method ?? 'Scripted approvals against invalid synthetic invoices.'} />
          <Measure label="Valid invoices processed correctly" value={value('validProcessedCorrectly', 'validTested')}
            method={domain?.validProcessedCorrectly?.method ?? 'Committed postings compared with fixture ground truth.'} />
          <Measure label="Duplicate postings after replay" value={value('duplicatePostingsAfterReplay')}
            method={domain?.duplicatePostingsAfterReplay?.method ?? 'Ledger checked after replaying the synthetic inbox.'} />
          <Measure label="Trace coverage" value={value('traceCoverage')}
            method={domain?.traceCoverage?.method ?? 'Posting attempts checked for a complete trace.'} />
        </dl>
        <Link prefetch={false} className={linkClass} href="/scorecard">View the invoice intake scorecard</Link>
      </section>
      <p className={`${panelClass} leading-relaxed text-muted`}>
        Concept build by Shipwright Labs. Northbeam Supplies and all vendors are fictional; all data is synthetic;
        the extractor is a mock model. Not legal advice: TraceBook helps produce evidence; it does not certify compliance.
      </p>
    </div>
  );
}
