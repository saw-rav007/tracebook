import { z } from "zod";

const envSchema = z.object({
  DEMO_MODE: z.enum(["0", "1"]).default("1"),
  DATABASE_URL: z.string().url().optional(),
  TRACEBOOK_SIGNING_KEY: z.string().optional(),
  TRACEBOOK_SIGNING_KEY_ID: z.string().optional(),
  DEMO_TENANT_HMAC_SECRET: z.string().optional(),
  LLM_PROVIDER: z.enum(["mock", "openai", "anthropic"]).default("mock"),
});

export const env = envSchema.parse({
  DEMO_MODE: process.env.DEMO_MODE,
  DATABASE_URL: process.env.DATABASE_URL || undefined,
  TRACEBOOK_SIGNING_KEY: process.env.TRACEBOOK_SIGNING_KEY || undefined,
  TRACEBOOK_SIGNING_KEY_ID: process.env.TRACEBOOK_SIGNING_KEY_ID || undefined,
  DEMO_TENANT_HMAC_SECRET: process.env.DEMO_TENANT_HMAC_SECRET || undefined,
  LLM_PROVIDER: process.env.LLM_PROVIDER,
});
