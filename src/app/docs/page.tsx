export default function DocsPage() {
  return (
    <div className="max-w-2xl space-y-5">
      <h1 className="text-4xl font-semibold tracking-tight">Documentation</h1>
      <p className="leading-relaxed text-muted">
        A TraceBook event belongs to a decision and describes one step in its history. An
        integration can record steps such as an input, a model call, an output, or a human review.
      </p>
    </div>
  );
}
