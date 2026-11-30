import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import referenceData from '../../../fixtures/invoices/reference.json';
import scenarioData from '../../../fixtures/invoices/scenarios.json';
import seedData from '../../../fixtures/invoices/seed.json';
import { CURRENCIES, invoiceValuesSchema, type Reference } from './types';

const currency = z.enum(CURRENCIES);
const cents = z.number().int().safe().positive();
export const reference: Reference = z.object({
  vendors: z.array(z.object({
    id: z.string(), name: z.string(), currency,
    tax_rates_bps: z.array(z.number().int().nonnegative().max(10_000)),
    limit_cents: cents, allowlisted: z.boolean(),
  })),
  purchase_orders: z.array(z.object({
    id: z.string(), vendor_id: z.string(), currency, amount_cents: cents,
  })),
}).parse(referenceData);

export const invoiceScenarios = z.array(z.object({
  scenario_id: z.string(), file: z.string().regex(/^\d{4}\.txt$/),
  decision_id: z.string().regex(/^nb-inv-\d{4}$/),
  label: z.enum(['valid', 'invalid']), type: z.string(), truth: invoiceValuesSchema.nullable(), notes: z.string(),
})).parse(scenarioData).sort((a, b) => a.file.localeCompare(b.file));

export const fixtureSeed = z.number().int().nonnegative().parse(seedData.seed);
const byFile = new Map(invoiceScenarios.map((scenario) => [scenario.file, scenario]));
export const scenariosByDecision = new Map(invoiceScenarios.map((scenario) => [scenario.decision_id, scenario]));
export const DEMO_AS_OF = '2026-11-30';

export function requireScenario(file: string) {
  const scenario = byFile.get(file);
  if (!scenario) throw new Error('Unknown inbox file');
  return scenario;
}

export function readInvoice(file: string): Promise<string> {
  const scenario = requireScenario(file);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Validated against the bundled inbox manifest.
  return readFile(join(process.cwd(), 'fixtures/invoices/inbox', scenario.file), 'utf8');
}
