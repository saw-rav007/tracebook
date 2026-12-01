import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // PGlite loads wasm/data from its package dir; bundling `ws` mangles its optional bufferutil shim (b.mask is not a function) and kills the Neon WebSocket driver. Keep all three external.
  serverExternalPackages: ["@electric-sql/pglite", "ws", "@neondatabase/serverless"],
  outputFileTracingIncludes: {
    "/*": ["./drizzle/**/*", "./src/lib/export/verify.mjs", "./fixtures/invoices/inbox/**/*"],
    "/": ["./proof/proof.json"],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default nextConfig;
