import Link from "next/link";

export default function HomePage() {
  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
        A tamper-evident log for AI decisions
      </h1>
      <p className="text-lg leading-relaxed text-muted">
        TraceBook is a concept build for tracing what an AI system received, how it reached a
        recommendation, and where a human reviewer intervened.
      </p>
      <Link
        href="/demo"
        className="inline-block font-semibold text-accent underline underline-offset-4"
      >
        Explore the Fairway demo
      </Link>
    </div>
  );
}
