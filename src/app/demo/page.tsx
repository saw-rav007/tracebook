import Link from "next/link";

export default function DemoPage() {
  return (
    <div className="max-w-2xl space-y-5">
      <h1 className="text-4xl font-semibold tracking-tight">Fairway Lending demo</h1>
      <p className="leading-relaxed text-muted">
        Fairway Lending is a fictional loan pre-screening assistant. The demo uses synthetic
        enquiries to illustrate how a recommendation and a human review can be traced.
      </p>
      <Link
        href="/decisions/fairway-sample"
        className="inline-block font-semibold text-accent underline underline-offset-4"
      >
        View the sample decision timeline
      </Link>
    </div>
  );
}
