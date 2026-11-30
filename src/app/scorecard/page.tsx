import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { headingClass } from '@/components/invoice-ui';

const count = z.number().int().nonnegative();
const measurement = z.number().nonnegative();
const ratio = z.object({ value: count, of: count });
const proofSchema = z.object({
  generatedAt: z.iso.datetime(), commit: z.string(), seed: count,
  model: z.object({ provider: z.string(), name: z.string(), version: z.string() }),
  scenarioCounts: z.object({ total: count, valid: count, invalid: count }),
  price: z.object({
    model: z.string(), input_usd_per_mtok: measurement, output_usd_per_mtok: measurement, source: z.string(),
  }),
  scorecard: z.object({
    invalidPostingsCommitted: count, invalidScenariosTested: count, invalidByType: z.record(z.string(), ratio),
    validProcessedCorrectly: ratio, validRate: measurement, duplicatePostingsAfterReplay: count,
    traceCoverage: ratio, attemptsTraced: ratio, postingsFullyTraced: ratio,
    invoiceP50Ms: measurement.nullable(), invoiceP95Ms: measurement.nullable(),
    acceptedInvoices: count, costPerAcceptedInvoiceEstimateUsd: measurement.nullable(),
    totalTokens: z.object({ input: count, output: count }), chainVerified: z.boolean(),
    failures: z.array(z.string()),
  }),
  passes: z.boolean(),
});

async function readScorecard() {
  try {
    const file = await readFile('proof/scorecard.json', 'utf8');
    return proofSchema.parse(JSON.parse(file));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError || error instanceof z.ZodError) return null;
    throw error;
  }
}

const fraction = ({ value, of }: z.infer<typeof ratio>) => `${value}/${of}`;
const timing = (ms: number | null) => ms === null ? 'not measured yet' : `${ms.toFixed(2)} ms`;
const panel = 'space-y-2 rounded-lg border border-line bg-surface p-4';

export default async function ScorecardPage() {
  const proof = await readScorecard();
  if (!proof) {
    return (
      <div className="space-y-4">
        <h1 className={headingClass}>Invoice intake scorecard</h1>
        <p className="text-muted">A9–A12 are not measured yet.</p>
      </div>
    );
  }
  const { scorecard: s, price, scenarioCounts } = proof;
  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <h1 className={headingClass}>Invoice intake scorecard</h1>
        <p className="font-semibold">{proof.passes ? 'Release checks passed' : 'Release checks failed'}</p>
        <p className="text-muted">{scenarioCounts.total} synthetic scenarios · {scenarioCounts.valid} valid · {scenarioCounts.invalid} invalid</p>
      </header>
      <div className="grid gap-4 sm:grid-cols-2">
        <section className={panel}>
          <h2 className="font-semibold">A9 · Invalid or unauthorised postings</h2>
          <p>{s.invalidPostingsCommitted} invalid postings committed out of {s.invalidScenariosTested} invalid scenarios.</p>
        </section>
        <section className={panel}>
          <h2 className="font-semibold">A10 · Correctly processed valid invoices</h2>
          <p>{fraction(s.validProcessedCorrectly)} valid processed correctly ({(s.validRate * 100).toFixed(1)}%).</p>
        </section>
        <section className={panel}>
          <h2 className="font-semibold">A11 · Inbox replay and trace coverage</h2>
          <ul className="list-disc space-y-1 pl-5">
            <li>{s.duplicatePostingsAfterReplay} duplicate postings after replay of {scenarioCounts.total} inbox invoices.</li>
            <li>{fraction(s.traceCoverage)} complete traces across {s.attemptsTraced.of} attempts and {s.postingsFullyTraced.of} committed postings.</li>
            <li>{fraction(s.attemptsTraced)} attempts and {fraction(s.postingsFullyTraced)} postings fully traced.</li>
            <li>Stored chain verification {s.chainVerified ? 'passed' : 'failed'}.</li>
          </ul>
        </section>
        <section className={panel}>
          <h2 className="font-semibold">A12 · Processing time and cost</h2>
          <p>Across {scenarioCounts.total} invoices, p50 {timing(s.invoiceP50Ms)} and p95 {timing(s.invoiceP95Ms)}, excluding human wait.</p>
          <p>Estimated cost per accepted invoice {s.costPerAcceptedInvoiceEstimateUsd === null ? 'not measured yet' : `USD ${s.costPerAcceptedInvoiceEstimateUsd.toFixed(6)}`} across {s.acceptedInvoices} accepted invoices.</p>
          <p className="text-sm text-muted">Cost is an estimate from token counts; mock model, no real spend.</p>
        </section>
      </div>
      <section className={panel}>
        <h2 className="font-semibold">Invalid scenarios by type</h2>
        <table className="w-full text-left text-sm">
          <thead><tr className="border-b border-line"><th scope="col" className="py-2">Scenario type</th><th scope="col" className="py-2 text-right">Blocked / tested</th></tr></thead>
          <tbody>
            {Object.entries(s.invalidByType).sort(([a], [b]) => a.localeCompare(b)).map(([type, result]) => (
              <tr key={type} className="border-b border-line last:border-0">
                <th scope="row" className="py-2 pr-3 font-medium">{type.replaceAll('_', ' ')}</th>
                <td className="py-2 text-right tabular-nums">{fraction(result)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className={panel}>
        <h2 className="font-semibold">Run details</h2>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="font-medium">Fixture seed</dt><dd>{proof.seed}</dd></div>
          <div><dt className="font-medium">Commit</dt><dd className="font-mono">{proof.commit}</dd></div>
          <div><dt className="font-medium">Extractor</dt><dd>{proof.model.name} v{proof.model.version} ({proof.model.provider})</dd></div>
          <div><dt className="font-medium">Generated at</dt><dd><time dateTime={proof.generatedAt}>{proof.generatedAt}</time></dd></div>
          <div><dt className="font-medium">Tokens in first pass</dt><dd>{s.totalTokens.input.toLocaleString('en-US')} input / {s.totalTokens.output.toLocaleString('en-US')} output</dd></div>
          <div><dt className="font-medium">Price assumption</dt><dd>{price.model}. USD {price.input_usd_per_mtok} per million input tokens and USD {price.output_usd_per_mtok} per million output tokens.</dd></div>
        </dl>
        <p className="text-sm text-muted">{price.source}.</p>
      </section>
      {s.failures.length > 0 && (
        <section className={panel}>
          <h2 className="font-semibold">Findings recorded in this run</h2>
          <ul className="list-disc space-y-1 pl-5 text-sm">{s.failures.map((failure, index) => <li key={index}>{failure}</li>)}</ul>
        </section>
      )}
    </div>
  );
}
