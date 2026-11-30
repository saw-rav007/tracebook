import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "TraceBook — tamper-evident AI decision log (concept build)",
};

// Next needs to render each request to apply the middleware's fresh CSP nonce.
export const dynamic = "force-dynamic";

const navigation = [
  { href: '/demo', label: 'Demo' },
  { href: '/review', label: 'Review' },
  { href: '/scorecard', label: 'Scorecard' },
  { href: '/decisions', label: 'Decisions' },
  { href: '/integrity', label: 'Integrity' },
  { href: '/export', label: 'Export' },
  { href: '/docs', label: 'Docs' },
];

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="flex min-h-dvh flex-col">
        <a
          href="#main-content"
          className="sr-only z-10 rounded bg-surface px-4 py-2 font-semibold text-accent focus:not-sr-only focus:fixed focus:top-4 focus:left-4"
        >
          Skip to main content
        </a>
        <header className="border-b border-line bg-surface">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-10 gap-y-3 px-6 py-5">
            <Link href="/" prefetch={false} className="text-lg font-semibold text-ink hover:underline">
              TraceBook
            </Link>
            <nav aria-label="Main">
              <ul className="flex flex-wrap gap-x-5 gap-y-2 text-sm font-medium text-muted">
                {navigation.map(({ href, label }) => (
                  <li key={href}>
                    <Link href={href} prefetch={false} className="inline-block py-1 hover:text-accent hover:underline">
                      {label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          </div>
        </header>
        <main
          id="main-content"
          tabIndex={-1}
          className="mx-auto w-full max-w-5xl flex-1 px-6 py-12 sm:py-20"
        >
          {children}
        </main>
        <footer className="border-t border-line bg-surface">
          <p className="mx-auto max-w-5xl px-6 py-5 text-sm text-muted">
            Concept build by Shipwright Labs. Synthetic data. Not legal advice.
          </p>
        </footer>
      </body>
    </html>
  );
}
