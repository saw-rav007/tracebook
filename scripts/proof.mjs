import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import * as os from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { unzipCanonical, verifyPackBytes } from '../src/lib/export/verify.mjs';
import { launch, resetDataDir, root, run } from './lib/local-run.mjs';
import { exportMetrics, ingestMetrics, lighthouseMetrics, medianMobile, scorecardMetrics, tamperMetrics } from './lib/proof-metrics.mjs';

const url = 'http://localhost:3103';
const pages = ['/', '/demo', '/review', '/scorecard', '/decisions', '/integrity', '/export', '/docs'];
const headerNames = [
  'content-security-policy', 'strict-transport-security', 'x-content-type-options',
  'referrer-policy', 'permissions-policy', 'x-frame-options',
];
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, data) => writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
const node = (args, options) => run(process.execPath, args, options);

async function freshReport(path, produce) {
  const previous = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  const { code } = await produce();
  const current = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  if (current === undefined || current === previous) throw new Error(`No new report at ${path} (exit ${code})`);
  return { ...readJson(path), code };
}

async function step(label, work) {
  const start = performance.now();
  console.log(`[proof] ${label}`);
  try {
    return await work();
  } finally {
    console.log(`[proof] ${label} (${((performance.now() - start) / 1000).toFixed(2)} s)`);
  }
}

async function get(path) {
  const response = await fetch(`${url}${path}`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`GET ${path} returned HTTP ${response.status}`);
  }
  return response;
}

async function ensurePortAvailable() {
  await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(3103, () => probe.close(resolve));
  });
}

async function waitForServer(server) {
  const cancel = new AbortController();
  const timeout = AbortSignal.any([cancel.signal, AbortSignal.timeout(120_000)]);
  const wait = async () => {
    while (!timeout.aborted) {
      try {
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([timeout, AbortSignal.timeout(2_000)]) });
        await response.body?.cancel();
        if (response.status === 200) return;
      } catch (error) {
        if (timeout.aborted) break;
        if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
      }
      await sleep(500, undefined, { signal: timeout }).catch((error) => {
        if (!timeout.aborted) throw error;
      });
    }
    throw new Error('GET / did not return 200 within 120 seconds');
  };
  try {
    await Promise.race([wait(), server.result.then(({ code, signal }) => {
      throw new Error(`Next server exited during startup (${code ?? signal})`);
    })]);
  } finally {
    cancel.abort();
  }
}

async function stopServer({ child, result }) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    await run('taskkill.exe', ['/pid', String(child.pid), '/T', '/F']);
  } else {
    process.kill(-child.pid, 'SIGTERM');
  }
  await result;
}

async function unitTests() {
  rmSync('proof/tmp/vitest.json', { force: true });
  rmSync('proof/tmp/coverage/coverage-summary.json', { force: true });
  const { code } = await run('npx', [
    'vitest', 'run', '--coverage', '--reporter=json', '--outputFile=proof/tmp/vitest.json',
    '--coverage.reporter=json-summary', '--coverage.reportsDirectory=proof/tmp/coverage',
    '--coverage.reportOnFailure',
  ], { allowFailure: true });
  const report = readJson('proof/tmp/vitest.json');
  const { total } = readJson('proof/tmp/coverage/coverage-summary.json');
  const redactionFile = report.testResults.find(({ name }) => name.replaceAll('\\', '/').endsWith('/tests/redaction.test.ts'));
  if (!redactionFile) throw new Error('Missing tests/redaction.test.ts in the Vitest report');
  return {
    code, total: report.numTotalTests, passed: report.numPassedTests, failed: report.numFailedTests,
    coverageLines: total.lines.pct, redactionTests: redactionFile.assertionResults.length,
  };
}

async function securityHeaders() {
  const response = await get('/');
  await response.body?.cancel();
  const csp = response.headers.get('content-security-policy') ?? '';
  const headers = Object.fromEntries(headerNames.map((name) => [name, response.headers.has(name)]));
  const directives = csp.split(';').map((directive) => directive.trim().split(/\s+/));
  const script = directives.find(([name]) => name === 'script-src');
  const ancestors = directives.find(([name]) => name === 'frame-ancestors');
  headers['csp-strict'] = Boolean(script?.length > 1 && !script.includes("'unsafe-inline'")
    && ancestors?.length === 2 && ancestors[1] === "'none'");
  return { headers, csp };
}

async function measureExport() {
  const expectKey = process.env.TRACEBOOK_SIGNING_KEY_ID;
  if (!expectKey) throw new Error('TRACEBOOK_SIGNING_KEY_ID is required for the offline verifier');
  const response = await get('/api/export');
  const pack = Buffer.from(await response.arrayBuffer());
  writeFileSync('proof/tmp/pack.zip', pack);
  const entries = new Map(unzipCanonical(pack).map(({ name, data }) => [name, data]));
  const eventsInDemoDataset = JSON.parse(entries.get('manifest.json').toString('utf8')).range.to_seq;

  const tailLength = 22;
  const spreadCount = 200 - tailLength;
  if (pack.length < 200) throw new Error('Pack is too small for 200 distinct byte-flip checks');
  const positions = [
    ...Array.from({ length: spreadCount }, (_, index) => Math.floor(index * (pack.length - tailLength - 1) / (spreadCount - 1))),
    ...Array.from({ length: tailLength }, (_, index) => pack.length - tailLength + index),
  ];
  const directory = mkdtempSync(join(os.tmpdir(), 'tracebook-verify-'));
  try {
    writeFileSync(join(directory, 'verify.mjs'), entries.get('verify.mjs'));
    writeFileSync(join(directory, 'pack.zip'), pack);
    const options = { cwd: directory, env: { PATH: process.env.PATH ?? '' }, allowFailure: true };
    const verified = await node(['verify.mjs', 'pack.zip', '--expect-key', expectKey], options);
    let flipsDetected = 0;
    const flipped = Buffer.from(pack);
    for (const position of positions) {
      flipped[position] ^= 1;
      if (!verifyPackBytes(flipped, { expectKey }).ok) flipsDetected++;
      flipped[position] ^= 1;
    }
    flipped[positions.at(-1)] ^= 1;
    writeFileSync(join(directory, 'flipped.zip'), flipped);
    const flippedRun = await node(['verify.mjs', 'flipped.zip', '--expect-key', expectKey], options);
    return {
      exportVerifies: verified.code === 0, flipCases: positions.length, flipsDetected,
      cliRejectedFlip: flippedRun.code === 1, eventsInDemoDataset,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function runLighthouse(path, output, env) {
  await run('npx', [
    '-y', 'lighthouse@12.6.0', `${url}${path}`, '--quiet', '--chrome-flags=--headless=new --no-sandbox',
    '--only-categories=performance,accessibility,best-practices,seo', '--form-factor=mobile',
    '--output=json', `--output-path=${output}`,
  ], { env });
  return readJson(output);
}

async function measureLighthouse(env) {
  const lighthouseEnv = { ...env, CHROME_PATH: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' };
  const home = [];
  for (let i = 1; i <= 5; i++) {
    home.push(lighthouseMetrics(await step(`Lighthouse / (${i}/5)`, () => runLighthouse('/', `proof/tmp/lh-${i}.json`, lighthouseEnv))));
  }
  const results = {};
  for (const path of pages.slice(1)) {
    const report = await step(`Lighthouse ${path}`, () => runLighthouse(path, `proof/tmp/lh${path.replace('/', '-')}.json`, lighthouseEnv));
    const { performance, accessibility } = medianMobile([lighthouseMetrics(report)]);
    results[path] = { performance, accessibility };
    console.log(`[proof] ${path} performance ${performance}, accessibility ${accessibility}`);
  }
  writeJson('proof/tmp/lh-pages.json', results);
  return medianMobile(home);
}

async function e2eTests(env) {
  const output = 'proof/tmp/playwright.json';
  rmSync(output, { force: true });
  const { code } = await run('npx', ['playwright', 'test', '--reporter=json'], {
    env: { ...env, PW_REUSE: '1', PLAYWRIGHT_JSON_OUTPUT_FILE: output }, allowFailure: true,
  });
  const { stats, errors } = readJson(output);
  return {
    code, errors, total: stats.expected + stats.unexpected + stats.flaky + stats.skipped,
    passed: stats.expected + stats.flaky, failed: stats.unexpected,
  };
}

async function audit() {
  const { code, stdout } = await run('npm', ['audit', '--omit=dev', '--json'], { capture: true, allowFailure: true });
  const counts = JSON.parse(stdout).metadata?.vulnerabilities;
  if (![0, 1].includes(code) || !Number.isInteger(counts?.high) || !Number.isInteger(counts?.critical)) {
    throw new Error('npm audit did not provide high and critical vulnerability counts');
  }
  return counts.high + counts.critical;
}

async function main() {
  process.chdir(root);
  mkdirSync('proof/tmp', { recursive: true });
  await step('Ensure and load local keys', async () => {
    await node(['scripts/keys.mjs']);
    process.loadEnvFile('.env.local');
  });
  const unit = await step('Vitest and line coverage', unitTests);
  const tamper = await step('Tamper suite', () => freshReport('proof/tamper.json', () =>
    node(['scripts/tamper-suite.mjs', '1000', '20261130'], { allowFailure: true })));
  const env = {
    ...process.env, DATABASE_URL: '', DEMO_MODE: '1', NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
    PGLITE_DATA_DIR: resetDataDir('proof-pglite'),
  };
  await step('Seed fresh proof PGlite database', () => run('npm', ['run', 'seed'], { env }));
  await step('Build production app', () => run('npx', ['next', 'build'], { env }));

  let server;
  let failures;
  try {
    await step('Start production server and warm pages', async () => {
      await ensurePortAvailable();
      server = launch('npx', ['next', 'start', '-p', '3103'], { env, detached: process.platform !== 'win32' });
      await waitForServer(server);
      for (const path of pages) await (await get(path)).arrayBuffer();
    });
    const security = await step('Inspect security headers', securityHeaders);
    const exported = await step('Export demo dataset and verify intact and changed packs', measureExport);
    const bench = await step('Measure ingest throughput and latency', async () => {
      await node(['scripts/bench-ingest.mjs', '--url', url, '--json', 'proof/tmp/bench.json'], { env });
      return readJson('proof/tmp/bench.json');
    });
    const scored = await step('Run in-memory invoice scorecard', () => freshReport('proof/scorecard.json', () =>
      run('npm', ['run', 'scorecard'], { env, allowFailure: true })));
    const mobile = await step('Measure mobile Lighthouse', () => measureLighthouse(env));
    const e2e = await step('Run Chromium end-to-end and axe tests', () => e2eTests(env));
    const npmAuditHighCritical = await step('Audit production dependencies', audit);
    const { stdout } = await step('Read Git revision', () => run('git', [
      '-c', `safe.directory=${process.cwd().replaceAll('\\', '/')}`, 'rev-parse', '--short', 'HEAD',
    ], { capture: true }));

    await step('Write proof/proof.json', () => writeJson('proof/proof.json', {
      showcase: 'tracebook', version: 1, generatedAt: new Date().toISOString(), commit: stdout.trim(),
      environment: {
        node: process.version,
        os: `${os.type()} ${os.release()} ${os.arch()}, ${os.cpus()[0].model}, ${Math.round(os.totalmem() / 2 ** 30)} GB`,
        note: 'local production build (next start), PGlite in-process, Lighthouse 12.6.0 simulated mobile, median of 5',
      },
      tests: {
        unit: unit.total, e2e: e2e.total, passed: unit.passed + e2e.passed,
        failed: unit.failed + e2e.failed, coverageLines: unit.coverageLines,
      },
      lighthouse: { runs: 5, mobile },
      security: { ...security, npmAuditHighCritical, semgrepFindings: null },
      domain: {
        ...tamperMetrics(tamper), ...exportMetrics(exported), ...ingestMetrics(bench, unit.redactionTests),
        ...scorecardMetrics(scored),
      },
    }));

    const { scorecard } = scored;
    failures = [
      [unit.code === 0 && unit.total > 0 && unit.failed === 0, 'Unit tests failed'],
      [e2e.code === 0 && e2e.total > 0 && e2e.failed === 0 && e2e.errors.length === 0, 'End-to-end tests failed'],
      [tamper.code === 0 && tamper.cases === 1000 && tamper.detected === tamper.cases, 'Tamper detection incomplete'],
      [tamper.seqCorrect === tamper.cases, 'Incorrect first bad sequence in tamper suite'],
      [tamper.checkpointForgeryDetected === tamper.checkpointForgeryCases, 'Checkpoint forgery detection incomplete'],
      [tamper.truncationDetected === tamper.truncationCases, 'Signed-tail truncation detection incomplete'],
      [tamper.controlFalsePositives === 0, 'Intact packs triggered false alarms'],
      [exported.exportVerifies, 'Offline export verification failed'],
      [exported.flipsDetected === exported.flipCases && exported.cliRejectedFlip, 'Byte-flip detection incomplete'],
      [bench.ingestEventsPerSec >= 1000, 'Ingest throughput below 1000 events/s'],
      [bench.ingestP95Ms < 50, 'Ingest p95 at or above 50 ms'],
      [mobile.performance >= 95 && mobile.accessibility === 100, 'Home Lighthouse mobile medians below target'],
      [Object.values(security.headers).every(Boolean), 'Security headers incomplete'],
      [npmAuditHighCritical === 0, 'High or critical production dependencies found by npm audit'],
      [scorecard.invalidPostingsCommitted === 0 && scorecard.invalidScenariosTested >= 60, 'Invalid invoice threshold failed'],
      [scorecard.validProcessedCorrectly.value / scorecard.validProcessedCorrectly.of >= 0.95, 'Valid invoice rate below 95%'],
      [scorecard.duplicatePostingsAfterReplay === 0, 'Duplicate postings after replay'],
      [scorecard.traceCoverage.of > 0 && scorecard.traceCoverage.value === scorecard.traceCoverage.of, 'Invoice trace coverage incomplete'],
      [scored.code === 0 && scored.passes, 'Invoice scorecard failed'],
    ].filter(([passed]) => !passed).map(([, message]) => message);
  } finally {
    if (server) await step('Stop production server', () => stopServer(server));
  }
  await step('Validate proof schema', () => node(['../_tools/validate-proof.mjs']));
  if (failures.length) throw new Error(`Acceptance failures:\n- ${failures.join('\n- ')}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
