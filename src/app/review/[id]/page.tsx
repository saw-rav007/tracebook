import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getApp } from '@/lib/app';
import { readInvoice } from '@/lib/invoice/fixtures';
import { formatMoney } from '@/lib/invoice/money';
import { inReviewQueue, readIntakeDecisions, readyInvoices } from '@/lib/invoice/queries';
import { CURRENCIES, VALUE_FIELDS } from '@/lib/invoice/types';
import { FieldChecks } from '@/components/invoice-field-checks';
import { buttonClass, EvidenceEmail, fieldLabels, headingClass, linkClass, primaryClass, vendorName } from '@/components/invoice-ui';
import { postApprovedInvoice, rejectInvoice } from './actions';
import ReviewForm from './review-form';

export default async function ReviewInvoicePage({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<{ error?: string }>;
}) {
  const { id } = await params;
  if (!/^nb-inv-\d{4}$/.test(id) || !process.env.TRACEBOOK_SIGNING_KEY) notFound();
  const [invoice] = readyInvoices(await readIntakeDecisions((await getApp()).db, id));
  if (!invoice) notFound();
  const { file, proposal, checks, status, refusal, approvedValues, rejectionReason } = invoice;
  const [text, { error }] = await Promise.all([readInvoice(file), searchParams]);
  const canReview = inReviewQueue(invoice);

  return (
    <div className="space-y-6">
      <Link href="/review" className={linkClass}>Back to review queue</Link>
      <header className="space-y-2">
        <h1 className={headingClass}>Review invoice {id}</h1>
        <p className="text-muted">{vendorName(proposal.values.vendor_id)} · {file}</p>
        <p className="font-semibold">Status <span className="ml-2 rounded bg-surface px-2 py-1 capitalize">{status}</span></p>
        {refusal && <p>Code refusal: {refusal.replaceAll('_', ' ')}.</p>}
        {rejectionReason && <p className="break-words">Rejection reason: {rejectionReason}</p>}
      </header>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <section className="min-w-0 space-y-3" aria-labelledby="email-heading">
          <h2 id="email-heading" className="text-xl font-semibold">Source email</h2>
          <p className="text-sm text-muted">Highlights mark the text cited by the extractor.</p>
          <EvidenceEmail text={text} evidence={proposal.evidence} />
          <div className="space-y-2 rounded-lg border border-line bg-surface p-4">
            <h3 className="font-semibold">Model opinion, never used by the checks</h3>
            <p className="text-sm">Recommendation: {proposal.recommendation}</p>
            <p className="break-words text-sm text-muted">{proposal.agent_note}</p>
          </div>
        </section>
        <section className="min-w-0 space-y-4" aria-labelledby="fields-heading">
          <h2 id="fields-heading" className="text-xl font-semibold">Proposed fields</h2>
          {canReview ? (
            <>
              <ReviewForm id={id} proposal={proposal.values} checks={checks.results} currencies={CURRENCIES} />
              <form action={rejectInvoice.bind(null, id)} className="space-y-3 rounded-lg border border-line bg-surface p-4">
                <h3 className="font-semibold">Reject invoice</h3>
                {error === 'rejection' && <p role="alert">Enter a rejection reason and a valid reviewer pseudonym.</p>}
                <label className="block text-sm font-medium">
                  Reviewer pseudonym
                  <input name="reviewer" defaultValue="reviewer-1" maxLength={48} required className="block min-h-11 w-full rounded-md border border-line bg-canvas px-3 py-2" />
                </label>
                <label className="block text-sm font-medium">
                  Reason for rejection
                  <textarea name="reason" required maxLength={500} rows={3} className="block w-full rounded-md border border-line bg-canvas px-3 py-2" />
                </label>
                <button type="submit" className={buttonClass}>Reject</button>
              </form>
            </>
          ) : (
            <div className="space-y-3 rounded-lg border border-line bg-surface p-4">
              <dl className="grid grid-cols-2 gap-3 text-sm">
                {VALUE_FIELDS.filter((field) => field !== 'lines').map((field) => {
                  const value = proposal.values[field];
                  return (
                    <div key={field} className="space-y-1">
                      <dt className="font-semibold">{fieldLabels[field]}</dt>
                      <dd className="break-words">{typeof value === 'number' ? formatMoney(value) : value ?? 'None'}</dd>
                      <dd><FieldChecks field={field} results={checks.results} /></dd>
                    </div>
                  );
                })}
              </dl>
              <h3 className="font-semibold">Line items</h3>
              <ul className="list-disc pl-5 text-sm">
                {proposal.values.lines.map((line, i) => <li key={i}>{line.description} · {line.quantity} × {formatMoney(line.unit_cents)} = {formatMoney(line.amount_cents)}</li>)}
              </ul>
              <FieldChecks field="lines" results={checks.results} />
            </div>
          )}
          {invoice.review === 'approved' && (
            <div className="space-y-3 rounded-lg border border-line bg-surface p-4">
              <h3 className="font-semibold">AP ledger</h3>
              {approvedValues && <p>Approved total: {approvedValues.currency} {formatMoney(approvedValues.total_cents)}</p>}
              {invoice.posted ? <p>Posted to the synthetic AP ledger.</p> : (
                <form action={postApprovedInvoice.bind(null, id)}>
                  <button type="submit" className={primaryClass}>Post to AP ledger</button>
                </form>
              )}
            </div>
          )}
        </section>
      </div>
      <Link href={`/decisions/${id}`} className={linkClass}>View decision timeline</Link>
    </div>
  );
}
