import Link from 'next/link';
import { getApp } from '@/lib/app';
import { formatMoney } from '@/lib/invoice/money';
import { inReviewQueue, readIntakeDecisions, readyInvoices } from '@/lib/invoice/queries';
import { buttonClass, headingClass, linkClass, primaryClass, vendorName } from '@/components/invoice-ui';
import { processInboxAction } from './actions';

const pageSize = 20;

export default async function DemoPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const configured = Boolean(process.env.TRACEBOOK_SIGNING_KEY && process.env.DEMO_TENANT_HMAC_SECRET);
  const invoices = configured ? readyInvoices(await readIntakeDecisions((await getApp()).db)) : [];
  const { page } = await searchParams;
  const pages = Math.max(1, Math.ceil(invoices.length / pageSize));
  const current = page && /^\d{1,6}$/.test(page) ? Math.max(1, Math.min(Number(page), pages)) : 1;
  const visible = invoices.slice((current - 1) * pageSize, current * pageSize);
  const counts = [
    ['Processed', invoices.length],
    ['In queue', invoices.filter(inReviewQueue).length],
    ['Posted', invoices.filter(({ status }) => status === 'posted').length],
    ['Refused by code', invoices.filter(({ status }) => status === 'refused').length],
  ] as const;

  return (
    <div className="space-y-8">
      <header className="max-w-2xl space-y-3">
        <h1 className={headingClass}>Northbeam Supplies invoice intake</h1>
        <p className="leading-relaxed text-muted">
          Northbeam Supplies (fictional) receives a synthetic inbox of supplier invoices.
          The mock agent proposes invoice fields and application code checks them.
          A human reviews and approves or rejects each proposal, and only application code can post an approved invoice to the AP ledger.
        </p>
      </header>
      <form action={processInboxAction} className="flex flex-wrap items-center gap-3">
        <button className={primaryClass} type="submit" name="batch" value="next" disabled={!configured}>Process next 10 invoices</button>
        <button className={buttonClass} type="submit" name="batch" value="replay" disabled={!configured}>Replay whole inbox</button>
      </form>
      {!configured && <p className="text-sm text-muted">Configure the demo signing key and ingest secret to enable invoice intake.</p>}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {counts.map(([label, count]) => (
          <div key={label} className="rounded-lg border border-line bg-surface p-4">
            <dt className="text-sm font-medium text-muted">{label}</dt>
            <dd className="mt-1 text-2xl font-semibold tabular-nums">{count}</dd>
          </div>
        ))}
      </dl>
      <section aria-labelledby="processed-invoices" className="space-y-4">
        <h2 id="processed-invoices" className="text-xl font-semibold">Processed invoices</h2>
        {visible.length === 0 ? <p className="text-muted">No invoices have been processed yet.</p> : (
          <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
            {visible.map(({ id, file, proposal, approvedValues, status, checks, refusal }) => {
              const values = approvedValues ?? proposal.values;
              const reasons = checks.results.filter((check) => !check.ok);
              return (
                <li key={id} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <h3 className="font-semibold">{vendorName(values.vendor_id)} <span className="ml-1 font-mono text-sm font-normal text-muted">{file}</span></h3>
                    <p className="tabular-nums">{values.currency} {formatMoney(values.total_cents)} <span className="ml-2 rounded bg-canvas px-2 py-1 text-sm font-medium capitalize">{status}</span></p>
                  </div>
                  {refusal && <p className="text-sm">Code refusal: {refusal.replaceAll('_', ' ')}</p>}
                  {reasons.length ? (
                    <ul aria-label="Failing intake checks" className="list-disc space-y-1 pl-5 text-sm text-muted">
                      {reasons.map((check) => <li key={check.code}>{check.reason}</li>)}
                    </ul>
                  ) : <p className="text-sm text-muted">No failing intake checks.</p>}
                  <div className="flex flex-wrap gap-x-4 text-sm">
                    <Link href={`/review/${id}`} aria-label={`Review invoice ${id}`} className={linkClass} prefetch={false}>Review invoice</Link>
                    <Link href={`/decisions/${id}`} aria-label={`Decision timeline for ${id}`} className={linkClass} prefetch={false}>Decision timeline</Link>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {pages > 1 && (
          <nav aria-label="Processed invoice pages" className="flex flex-wrap gap-4 text-sm">
            {current > 1 && <Link href={`/demo?page=${current - 1}`} className={linkClass}>Newer invoices</Link>}
            <span>Page {current} of {pages}</span>
            {current < pages && <Link href={`/demo?page=${current + 1}`} className={linkClass}>Older invoices</Link>}
          </nav>
        )}
      </section>
    </div>
  );
}
