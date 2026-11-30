import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  codeBlockClass, Field, formatTotal, Hash, linkClass, panelClass, sectionTitleClass,
  StatusBadge, titleClass, UtcTime,
} from '@/components/viewer-ui';
import { canonicalize, type JsonValue } from '@/lib/canonical';
import type { StoredEvent } from '@/lib/chain/store';
import { decisionStatus, getDecision, invoiceCents, payloadFields } from '@/lib/queries';

function Value({ value }: { value: JsonValue | undefined }) {
  if (value === undefined) return '—';
  if (typeof value === 'string') return /^[0-9a-f]{64}$/i.test(value) ? <Hash value={value} /> : value;
  if (value === null || typeof value !== 'object') return String(value);
  // JSON.stringify provides the indentation; React escapes each text fragment.
  const parts = JSON.stringify(value, null, 2).split(/("[0-9a-f]{64}")/i);
  return (
    <pre className={codeBlockClass}>
      {parts.map((part, index) => index % 2 === 0 ? part : (
        <span key={index}>&quot;<Hash value={part.slice(1, -1)} />&quot;</span>
      ))}
    </pre>
  );
}

function ReviewDetails({ payload }: { payload: ReturnType<typeof payloadFields> }) {
  const before = payloadFields(payload.before ?? null);
  const after = payloadFields(payload.after ?? null);
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => {
    const oldValue = before[key];
    const newValue = after[key];
    if (oldValue === undefined || newValue === undefined) return oldValue !== newValue;
    return canonicalize(oldValue) !== canonicalize(newValue);
  });
  const approved = typeof payload.approval_id === 'string';
  return (
    <div className="space-y-3">
      {(fields.length > 0 || approved) && (
        <p className="font-medium">{fields.length ? 'edited by reviewer' : 'approved as proposed'}</p>
      )}
      <dl className="grid gap-3 sm:grid-cols-2">
        {approved && <Field label="Approval ID"><Value value={payload.approval_id} /></Field>}
        {Array.isArray(payload.acknowledged_flags) && (
          <Field label="Acknowledged flags">{payload.acknowledged_flags.length
            ? <Value value={payload.acknowledged_flags} /> : 'None'}</Field>
        )}
      </dl>
      {fields.length > 0 && (
        <dl className="divide-y divide-line rounded-md border border-line bg-canvas px-3">
          {fields.map((key) => (
            <div key={key} className="grid gap-2 py-3 [overflow-wrap:anywhere] sm:grid-cols-[1fr_2fr_2fr]">
              <dt className="font-medium">{key}</dt>
              <dd><span className="block text-sm text-muted">Before</span><del className="block"><Value value={before[key]} /></del></dd>
              <dd><span className="block text-sm text-muted">After</span><ins className="block"><Value value={after[key]} /></ins></dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function EventCard({ event }: { event: StoredEvent }) {
  const payload = payloadFields(event.payload);
  const model = payloadFields(event.model);
  const failedChecks = event.kind === 'tool_call' && payload.tool === 'run_checks' && Array.isArray(payload.results)
    ? payload.results.map(payloadFields).filter(({ ok }) => ok === false)
    : [];
  return (
    <li className={`${panelClass} space-y-4`}>
      <h3 className="font-semibold [overflow-wrap:anywhere]">
        <span className="mr-3 text-sm text-muted tabular-nums">Seq {event.seq}</span>
        {event.kind}{typeof payload.tool === 'string' && ` · ${payload.tool}`}
      </h3>
      <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Actor">{event.actor}</Field>
        <Field label="Occurred at"><UtcTime value={event.occurred_at} /></Field>
        <Field label="Payload SHA-256"><Hash value={event.payload_sha256} /></Field>
        <Field label="Event hash"><Hash value={event.hash} /></Field>
        {event.model !== null && (
          <Field label="Model">
            {[model.provider, model.name, model.version].filter((part) => typeof part === 'string').join(' · ') || <Value value={event.model} />}
          </Field>
        )}
      </dl>
      {event.kind === 'model_call' && (typeof payload.recommendation === 'string' || typeof payload.agent_note === 'string') && (
        <div className="space-y-2 border-l border-accent pl-3 [overflow-wrap:anywhere]">
          <p className="text-sm font-semibold">Proposal · model opinion, not used by the checks</p>
          {typeof payload.recommendation === 'string' && <p>Recommendation <strong>{payload.recommendation}</strong></p>}
          {typeof payload.agent_note === 'string' && <p>{payload.agent_note}</p>}
        </div>
      )}
      {failedChecks.length > 0 && (
        <div className="space-y-2 [overflow-wrap:anywhere]">
          <p className="font-semibold">Failing checks</p>
          <ul className="list-disc space-y-1 pl-5">
            {failedChecks.map(({ code, reason }, index) => <li key={index}><Value value={code} /> · <Value value={reason} /></li>)}
          </ul>
        </div>
      )}
      {event.kind === 'human_review' && <ReviewDetails payload={payload} />}
      <details className="rounded-md border border-line p-3">
        <summary className="cursor-pointer font-medium text-accent">Redacted payload</summary>
        <div className="mt-3 whitespace-pre-wrap [overflow-wrap:anywhere]"><Value value={event.payload} /></div>
      </details>
      {model.params && (
        <details className="rounded-md border border-line p-3">
          <summary className="cursor-pointer font-medium text-accent">Model parameters</summary>
          <div className="mt-3"><Value value={model.params} /></div>
        </details>
      )}
    </li>
  );
}

export default async function DecisionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const events = await getDecision(id);
  if (!events) notFound();

  const status = decisionStatus(events);
  const last = events[events.length - 1];
  const model = events.slice().reverse().find((event) => event.kind === 'model_call');
  const values = payloadFields(payloadFields(model?.payload ?? null).values ?? null);
  const overridden = events.some(({ kind, payload }) => {
    const changed = payloadFields(payload).changed_fields;
    return kind === 'human_review' && Array.isArray(changed) && changed.length > 0;
  });

  return (
    <div className="space-y-6">
      <Link prefetch={false} href="/decisions" className={linkClass}>Back to decisions</Link>
      <header className={`${panelClass} space-y-4`}>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className={titleClass}>Decision timeline</h1>
          <StatusBadge status={status} />
          {overridden && <span className="rounded border border-line bg-canvas px-2 py-0.5 text-sm font-semibold">Reviewer edited fields</span>}
        </div>
        <p className="font-medium [overflow-wrap:anywhere]">{id}</p>
        <dl className="grid gap-3 sm:grid-cols-3">
          <Field label="System">{last.system_id} · {last.system_version}</Field>
          <Field label="Proposed vendor">{typeof values.vendor_id === 'string' ? values.vendor_id : '—'}</Field>
          <Field label="Proposed total"><span className="tabular-nums">{formatTotal(invoiceCents(values.total_cents), values.currency)}</span></Field>
        </dl>
        {status === 'needs_review' && <Link prefetch={false} className={linkClass} href={`/review/${encodeURIComponent(id)}`}>Open invoice review</Link>}
      </header>
      <section className="space-y-4">
        <h2 className={sectionTitleClass}>Events in chain order</h2>
        <ol className="space-y-3" role="list">
          {events.map((event) => <EventCard event={event} key={event.seq} />)}
        </ol>
      </section>
    </div>
  );
}
