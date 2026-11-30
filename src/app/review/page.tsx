import Link from 'next/link';
import { getApp } from '@/lib/app';
import { inReviewQueue, readIntakeDecisions, readyInvoices } from '@/lib/invoice/queries';
import { formatMoney } from '@/lib/invoice/money';
import { headingClass, linkClass, vendorName } from '@/components/invoice-ui';

export default async function ReviewQueuePage() {
  const configured = Boolean(process.env.TRACEBOOK_SIGNING_KEY);
  const invoices = configured ? readyInvoices(await readIntakeDecisions((await getApp()).db)).filter(inReviewQueue) : [];
  return (
    <div className="space-y-6">
      <h1 className={headingClass}>Invoice review queue</h1>
      <p className="text-muted">Every proposal requires human review before it can be posted to the synthetic AP ledger.</p>
      {invoices.length === 0 ? (
        <p className="rounded-lg border border-line bg-surface p-4">The queue is empty. <Link href="/demo" className={linkClass}>Open the inbox demo</Link>.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line bg-surface" tabIndex={0} role="region" aria-label="Invoices awaiting review">
          <table className="w-full text-left text-sm">
            <thead className="bg-canvas">
              <tr>{['Decision ID', 'Vendor', 'Proposed total', 'Failing checks'].map((label) => <th key={label} scope="col" className="px-4 py-3">{label}</th>)}</tr>
            </thead>
            <tbody>
              {invoices.map(({ id, proposal: { values }, checks }) => {
                const failed = checks.results.filter((check) => !check.ok);
                return (
                  <tr key={id} className="border-t border-line align-top">
                    <th scope="row" className="whitespace-nowrap px-4 py-3"><Link href={`/review/${id}`} className={linkClass} prefetch={false}>{id}</Link></th>
                    <td className="px-4 py-3">{vendorName(values.vendor_id)}</td>
                    <td className="whitespace-nowrap px-4 py-3 tabular-nums">{values.currency} {formatMoney(values.total_cents)}</td>
                    <td className="min-w-52 px-4 py-3">
                      {failed.length ? <ul className="list-disc space-y-1 pl-4">{failed.map((check) => <li key={check.code}>{check.reason}</li>)}</ul> : 'No failing checks'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
