import { describe, expect, it } from 'vitest';
import { ATTACKS, runTamperSuite } from '@/lib/chain/tamper';

describe('randomised tamper suite', () => {
  const s = runTamperSuite({ cases: 640, seed: 20261130 });
  it('detects every case and reports the first bad seq and kind correctly', () => {
    expect(s.failures).toEqual([]);
    expect(s.detected).toBe(s.cases);
    expect(s.seqCorrect).toBe(s.cases);
    expect(s.kindCorrect).toBe(s.cases);
  });
  it('covers every attack incl. checkpoint forgery and truncation', () => {
    for (const a of ATTACKS) expect(s.byAttack[a]?.cases ?? 0).toBeGreaterThanOrEqual(30);
    expect(s.checkpointForgeryDetected).toBe(s.checkpointForgeryCases);
    expect(s.truncationDetected).toBe(s.truncationCases);
  });
  it('reports the known undetectable window separately (unsealed tail rewritten, then exported)', () => {
    expect(s.undetectableWindowCases).toBeGreaterThan(3);
    expect(s.undetectableWindowUndetected).toBe(s.undetectableWindowCases);
  });
  it('raises no false alarms on untouched chains', () => {
    expect(s.controlCases).toBeGreaterThan(50);
    expect(s.controlFalsePositives).toBe(0);
  });
});
