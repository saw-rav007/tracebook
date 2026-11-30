import { expect, it, vi } from "vitest";

it("defaults DEMO_MODE to 1", async () => {
  vi.stubEnv("DEMO_MODE", undefined);
  try {
    const { env } = await import("@/lib/env");
    expect(env.DEMO_MODE).toBe("1");
  } finally {
    vi.unstubAllEnvs();
  }
});
