import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  timeout: 60_000,
  use: { baseURL: "http://localhost:3103" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: process.env.PW_REUSE === "1" ? undefined : {
    // Playwright starts webServer before globalSetup. Seed in its pre-start command
    // so PGlite has closed before Next starts and an existing server stays untouched.
    command: "node scripts/lib/e2e-setup.mjs && npm run build && npm run start",
    env: {
      DATABASE_URL: "",
      DEMO_MODE: "1",
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      PGLITE_DATA_DIR: ".data/e2e-pglite",
    },
    stdout: "pipe",
    reuseExistingServer: true,
    port: 3103,
    timeout: 240_000,
  },
});
