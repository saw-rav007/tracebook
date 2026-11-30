import Link from "next/link";

export default async function DecisionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  return (
    <div className="max-w-2xl space-y-5">
      <Link href="/decisions" className="inline-block text-accent underline underline-offset-4">
        Back to decisions
      </Link>
      <h1 className="text-4xl font-semibold tracking-tight">Decision timeline</h1>
      <dl className="rounded-lg border border-line bg-surface p-5">
        <dt className="text-sm font-medium text-muted">Decision ID</dt>
        <dd className="mt-1 font-mono break-all">{id}</dd>
      </dl>
      <p className="leading-relaxed text-muted">
        The timeline will show the enquiry, retrieved policy, model call, recommendation, and any
        human review in the order they occurred.
      </p>
    </div>
  );
}
