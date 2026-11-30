import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: [
      "src/**/*.test.ts",
      "scripts/**/*.test.ts",
      "packages/sdk/src/**/*.test.ts",
      "tests/**/*.test.ts",
    ],
    coverage: { provider: "v8", include: ["src/lib/**"] },
    testTimeout: 30000,
  },
});
