import Link from 'next/link';
import { z } from 'zod';
import {
  buttonClass, controlClass, DateFields, linkClass, panelClass,
  sectionTitleClass, StatusBadge, statusLabels, titleClass, UtcTime,
} from '@/components/viewer-ui';
import { decisionStatuses, listDecisions, listDecisionSystems } from '@/lib/queries';

const dateFilter = z.iso.date().refine((date) => !date.startsWith('0000')).optional().catch(undefined);
const filtersSchema = z.object({
  system: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/).optional().catch(undefined),
  outcome: z.enum(decisionStatuses).optional().catch(undefined),
  overridden: z.enum(['yes', 'no']).optional().catch(undefined),
  from: dateFilter,
  to: dateFilter,
  q: z.string().trim().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional().catch(undefined),
  page: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().min(1).max(Math.floor(Number.MAX_SAFE_INTEGER / 25))).catch(1),
});

const columnClass = 'px-4 py-2 align-top sm:py-3';
const mobileLabel = 'mr-2 text-sm font-medium text-muted sm:hidden';

export default async function DecisionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const filters = filtersSchema.parse(await searchParams);
  const { system, outcome, overridden, from, q, page } = filters;
  const to = from && filters.to && from > filters.to ? undefined : filters.to;
  const [{ rows, total }, systems] = await Promise.all([
    listDecisions({ system, outcome, overridden: overridden === undefined ? undefined : overridden === 'yes', from, to, q, page }),
    listDecisionSystems(),
  ]);
  const pageCount = Math.max(1, Math.ceil(total / 25));

  function pageHref(next: number) {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries({ system, outcome, overridden, from, to, q })) {
      if (value) query.set(name, value);
    }
    query.set('page', String(next));
    return `/decisions?${query}`;
  }

  return (
    <div className="space-y-7">
      <header className="space-y-2">
        <h1 className={titleClass}>Decisions</h1>
        <p className="text-muted">Browse decision traces in the synthetic Northbeam Supplies log.</p>
      </header>
      <form action="/decisions" method="get" className={`${panelClass} space-y-4`}>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <label className="grid content-start gap-1 text-sm font-medium">
            System
            <select name="system" className={controlClass} defaultValue={system}>
              <option value="">All systems</option>
              {[...new Set(system ? [...systems, system] : systems)].map((id) => <option key={id} value={id}>{id}</option>)}
            </select>
          </label>
          <label className="grid content-start gap-1 text-sm font-medium">
            Outcome
            <select name="outcome" className={controlClass} defaultValue={outcome}>
              <option value="">All outcomes</option>
              {decisionStatuses.map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}
            </select>
          </label>
          <label className="grid content-start gap-1 text-sm font-medium">
            Overridden
            <select name="overridden" className={controlClass} defaultValue={overridden}>
              <option value="">Any</option>
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </select>
          </label>
          <DateFields from={from} to={to} />
          <label className="grid content-start gap-1 text-sm font-medium">
            Decision ID contains
            <input type="search" name="q" maxLength={128} className={controlClass} defaultValue={q} />
          </label>
        </div>
        <p className="text-sm text-muted">Date filters match any event that occurred within the selected UTC days.</p>
        <div className="flex flex-wrap items-center gap-4">
          <button type="submit" className={buttonClass}>Apply filters</button>
          <Link prefetch={false} href="/decisions" className={linkClass}>Clear filters</Link>
        </div>
      </form>
      <section aria-labelledby="results-title" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="results-title" className={sectionTitleClass}>Results</h2>
          <p className="text-sm text-muted tabular-nums">{total} {total === 1 ? 'decision' : 'decisions'}</p>
        </div>
        {rows.length ? (
          <table aria-labelledby="results-title" role="table" className="block w-full text-left text-sm sm:table sm:table-fixed sm:rounded-md sm:border sm:border-line sm:bg-surface">
            <thead role="rowgroup" className="sr-only sm:not-sr-only sm:table-header-group">
              <tr role="row" className="border-b border-line">
                {['Decision', 'Outcome', 'Invoice', 'Review', 'Last event'].map((label) => (
                  <th key={label} role="columnheader" scope="col" className={columnClass}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody role="rowgroup" className="grid gap-3 sm:table-row-group">
              {rows.map((row) => (
                <tr role="row" key={row.decision_id} className="grid rounded-md border border-line bg-surface py-2 sm:table-row sm:rounded-none sm:border-0 sm:border-b">
                  <th role="rowheader" scope="row" className={`${columnClass} font-normal [overflow-wrap:anywhere]`}>
                    <Link prefetch={false} className={linkClass} href={`/decisions/${encodeURIComponent(row.decision_id)}`}>{row.decision_id}</Link>
                    <div className="mt-1 text-muted">{row.system_id} · {row.system_version}</div>
                  </th>
                  <td role="cell" className={columnClass}><span aria-hidden="true" className={mobileLabel}>Outcome</span><StatusBadge status={row.status} /></td>
                  <td role="cell" className={`${columnClass} tabular-nums [overflow-wrap:anywhere]`}>
                    <span aria-hidden="true" className={mobileLabel}>Invoice</span>
                    {row.vendor ?? '—'}
                    {row.total_cents !== null && <div>{row.total_cents.toLocaleString('en-US')} cents</div>}
                  </td>
                  <td role="cell" className={columnClass}>
                    <span aria-hidden="true" className={mobileLabel}>Review</span>
                    {row.overridden ? 'Edited' : row.reviewed ? 'Reviewed' : 'Awaiting review'}
                  </td>
                  <td role="cell" className={columnClass}>
                    <span aria-hidden="true" className={mobileLabel}>Last event</span><UtcTime value={row.last_at} />
                    <div className="mt-1 text-muted tabular-nums">{row.events} {row.events === 1 ? 'event' : 'events'}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className={panelClass}>{total ? 'This page is outside the result range.' : 'No decisions match these filters.'}</p>}
        {(pageCount > 1 || page > 1) && (
          <nav aria-label="Decision pages" className="flex flex-wrap items-center gap-4">
            {page > 1 && <Link prefetch={false} className={buttonClass} href={pageHref(Math.min(page - 1, pageCount))}>Previous</Link>}
            <span className="text-sm text-muted tabular-nums">{page <= pageCount ? `Page ${page} of ${pageCount}` : `${pageCount} result pages`}</span>
            {page < pageCount && <Link prefetch={false} className={buttonClass} href={pageHref(page + 1)}>Next</Link>}
          </nav>
        )}
      </section>
    </div>
  );
}
