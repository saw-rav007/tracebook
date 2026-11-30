import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const metric = z.object({
  value: z.union([z.number(), z.string(), z.boolean()]),
  unit: z.string(),
  method: z.string(),
});
const proofSchema = z.object({
  domain: z.record(z.string(), metric),
  lighthouse: z.object({
    runs: z.number().int().positive(),
    mobile: z.object({ performance: z.number(), accessibility: z.number() }),
  }).optional(),
});

export async function readProof() {
  try {
    const source = await readFile(join(process.cwd(), 'proof', 'proof.json'), 'utf8');
    const proof = proofSchema.safeParse(JSON.parse(source));
    return proof.success ? proof.data : null;
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      return null;
    }
    throw error;
  }
}
