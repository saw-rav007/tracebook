import Link from "next/link";

export default function DecisionsPage() {
  return (
    <div className="max-w-2xl space-y-5">
      <h1 className="text-4xl font-semibold tracking-tight">Decisions</h1>
      <p className="leading-relaxed text-muted">
        A decision timeline brings together the inputs, recommendation, and any human review.
      </p>
      <ul className="rounded-lg border border-line bg-surface p-5">
        <li>
          <Link
            href="/decisions/fairway-sample"
            className="font-semibold text-accent underline underline-offset-4"
          >
            Fairway loan pre-screen (synthetic sample)
          </Link>
        </li>
      </ul>
    </div>
  );
}
