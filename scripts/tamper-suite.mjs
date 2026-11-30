#!/usr/bin/env node
// Randomised tamper suite -> proof metrics. Usage: node scripts/tamper-suite.mjs [cases] [seed]
// Writes proof/tamper.json and exits non-zero unless 100% are detected with the right first bad seq.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tsImport } from 'tsx/esm/api';

const cases = Number(process.argv[2] ?? 1000);
const seed = Number(process.argv[3] ?? 20261130);
const { runTamperSuite } = await tsImport('../src/lib/chain/tamper.ts', import.meta.url);
const s = runTamperSuite({ cases, seed });
mkdirSync(new URL('../proof/', import.meta.url), { recursive: true });
writeFileSync(new URL('../proof/tamper.json', import.meta.url), JSON.stringify(s, null, 2) + '\n');
console.log(
  `tamper suite: ${s.detected}/${s.cases} detected, first-bad-seq correct ${s.seqCorrect}/${s.cases}, ` +
    `kind correct ${s.kindCorrect}/${s.cases}, checkpoint forgery ${s.checkpointForgeryDetected}/${s.checkpointForgeryCases}, ` +
    `truncation ${s.truncationDetected}/${s.truncationCases}, false alarms ${s.controlFalsePositives}/${s.controlCases}, known-limit window ${s.undetectableWindowUndetected}/${s.undetectableWindowCases} undetected as expected (${s.ms} ms, seed ${seed})`,
);
if (s.failures.length) {
  console.error(JSON.stringify(s.failures.slice(0, 5), null, 2));
  process.exit(1);
}
