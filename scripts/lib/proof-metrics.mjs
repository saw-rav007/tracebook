function metric(value, unit, method) {
  if (typeof value === 'number' ? !Number.isFinite(value) : !['string', 'boolean'].includes(typeof value)) {
    throw new Error(`Missing or invalid measurement for: ${method}`);
  }
  return { value, unit, method };
}

export function tamperMetrics(tamper) {
  return {
    tamperCases: metric(tamper.cases, 'cases', 'Ran the seeded tamper suite against synthetic signed evidence packs.'),
    tamperDetected: metric(tamper.detected, 'cases', 'Counted detectable tamper cases rejected by the verifier.'),
    tamperFirstBadSeqCorrect: metric(tamper.seqCorrect, 'cases', 'Compared each detected case’s reported first bad sequence with the expected sequence.'),
    checkpointForgeryCases: metric(tamper.checkpointForgeryCases, 'cases', 'Counted checkpoint forgery cases exercised by the seeded suite.'),
    checkpointForgeryDetected: metric(tamper.checkpointForgeryDetected, 'cases', 'Counted checkpoint forgery cases rejected by the verifier.'),
    truncationDetected: metric(tamper.truncationDetected, 'cases', `Counted detected signed-tail truncations across ${tamper.truncationCases} cases.`),
    tamperFalseAlarms: metric(`${tamper.controlFalsePositives}/${tamper.controlCases}`, 'cases', 'Counted intact control packs rejected by the verifier.'),
    undetectableWindowCases: metric(`${tamper.undetectableWindowUndetected}/${tamper.undetectableWindowCases} undetected (expected)`, 'cases', 'owner-level rewrite of events newer than the last checkpoint before any signed head covers them, then export; a known limit, never counted as detected'),
  };
}

export function scorecardMetrics({ scorecard, model, price }) {
  const { validProcessedCorrectly, traceCoverage, totalTokens } = scorecard;
  return {
    invalidPostingsCommitted: metric(scorecard.invalidPostingsCommitted, 'postings', 'Checked committed postings for invalid scenarios, deviations from truth, and missing traced approvals.'),
    invalidScenariosTested: metric(scorecard.invalidScenariosTested, 'scenarios', 'Counted invalid scenarios in the seeded synthetic inbox used by the scorecard.'),
    validProcessedCorrectly: metric(validProcessedCorrectly.value, 'invoices', 'Counted valid scenarios with exactly one posting matching fixture truth.'),
    validTested: metric(validProcessedCorrectly.of, 'invoices', 'Counted valid scenarios in the seeded synthetic inbox used by the scorecard.'),
    duplicatePostingsAfterReplay: metric(scorecard.duplicatePostingsAfterReplay, 'postings', 'Counted extra postings after replaying the full synthetic inbox and scripted reviews.'),
    traceCoverage: metric(`${traceCoverage.value}/${traceCoverage.of}`, 'traces', 'Counted complete traces for posting attempts and committed postings in the scorecard.'),
    invoiceP95Ms: metric(scorecard.invoiceP95Ms, 'ms', 'Measured the 95th percentile of initial invoice processing time through proposal and checks, excluding reviewer wait.'),
    costPerAcceptedInvoiceEstimate: metric(scorecard.costPerAcceptedInvoiceEstimateUsd, 'USD (estimate)',
      `Priced mock ${model.name} v${model.version} usage (${totalTokens.input} input and ${totalTokens.output} output tokens) at the scorecard’s illustrative rates of USD ${price.input_usd_per_mtok} per million input and USD ${price.output_usd_per_mtok} per million output tokens, then divided by ${scorecard.acceptedInvoices} accepted invoices to estimate cost without real spend.`),
  };
}

export function exportMetrics(result) {
  return {
    exportVerifies: metric(result.exportVerifies, 'boolean', 'Ran the exported standalone verifier in a fresh temporary directory with a pinned signing key and an environment containing only PATH.'),
    packByteFlipsDetected: metric(result.flipsDetected, 'cases', `Verified ${result.flipCases} independent single-byte changes spread across the ZIP and its final 22 bytes in process.`),
    eventsInDemoDataset: metric(result.eventsInDemoDataset, 'events', 'Read the head sequence from the full demo export manifest before ingesting benchmark events.'),
  };
}

export function ingestMetrics(bench, redactionTests) {
  return {
    ingestEventsPerSec: metric(bench.ingestEventsPerSec, 'events/s', `Took the faster of the one-sender (${bench.sequential.eventsPerSec.toFixed(1)} events/s) and four-sender (${bench.concurrent.eventsPerSec.toFixed(1)} events/s) measurements, each timed over ${bench.sequential.batches} batches of ${bench.sequential.batchSize} accepted events after two warm-up batches.`),
    ingestP95Ms: metric(bench.ingestP95Ms, 'ms', `Measured the nearest-rank 95th percentile of ${bench.singles} sequential single-event HTTP round trips.`),
    ingestP50Ms: metric(bench.ingestP50Ms, 'ms', `Measured the nearest-rank 50th percentile of ${bench.singles} sequential single-event HTTP round trips.`),
    redactionTests: metric(redactionTests, 'tests', 'Counted Vitest assertion results in tests/redaction.test.ts.'),
  };
}

export function lighthouseMetrics({ categories, audits }) {
  const scripts = audits['resource-summary'].details.items.find((item) => item.resourceType === 'script');
  const categoryScore = (name) => (categories[name]?.score ?? NaN) * 100;
  const metrics = {
    performance: categoryScore('performance'),
    accessibility: categoryScore('accessibility'),
    bestPractices: categoryScore('best-practices'),
    seo: categoryScore('seo'),
    lcpMs: audits['largest-contentful-paint'].numericValue,
    cls: audits['cumulative-layout-shift'].numericValue,
    tbtMs: audits['total-blocking-time'].numericValue,
    jsKbGz: scripts ? scripts.transferSize / 1024 : 0,
  };
  if (Object.values(metrics).some((value) => !Number.isFinite(value))) {
    throw new Error('Lighthouse report is missing a required mobile metric');
  }
  return metrics;
}

export function medianMobile(runs) {
  return Object.fromEntries(Object.keys(runs[0]).map((key) => {
    const median = runs.map((run) => run[key]).sort((a, b) => a - b)[Math.floor(runs.length / 2)];
    const scores = ['performance', 'accessibility', 'bestPractices', 'seo'];
    return [key, scores.includes(key) ? Math.round(median) : key === 'jsKbGz' ? Number(median.toFixed(1)) : median];
  }));
}
