import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";
import security from "eslint-plugin-security";

const compat = new FlatCompat({ baseDirectory: fileURLToPath(new URL(".", import.meta.url)) });

const config = [
  {
    ignores: [
      ".next/**",
      "next-env.d.ts",
      "node_modules/**",
      "coverage/**",
      "packages/sdk/dist/**",
      "playwright-report/**",
      "test-results/**",
      "proof/**",
      "drizzle/**",
    ],
  },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  security.configs.recommended,
  {
    rules: {
      // Flags every obj[key]; all keys here come from typed code, not request input. Reviewed.
      "security/detect-object-injection": "off",
    },
  },
  {
    // CLI tools: reading/writing the path the operator passes is their job.
    files: ["scripts/**", "e2e/**", "tests/**", "src/lib/export/verify.mjs"],
    rules: { "security/detect-non-literal-fs-filename": "off" },
  },
];

export default config;
