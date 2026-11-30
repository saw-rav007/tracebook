import { z } from 'zod';
import { buttonClass, controlClass, Field, Hash, panelClass, sectionTitleClass, titleClass, UtcTime } from '@/components/viewer-ui';
import { getApp } from '@/lib/app';
import type { VerifyResult } from '@/lib/chain/core';
import { checkpointHead, verifyStoredChain } from '@/lib/chain/store';
import { env } from '@/lib/env';
import { getIntegritySummary } from '@/lib/queries';
import { DEMO_TENANT } from '@/lib/tenants';
import { attacks, simulateTamper } from './simulation';

const tenantId = DEMO_TENANT.id;
const searchSchema = z.object({
  verify: z.literal('1').optional().catch(undefined),
  seal: z.literal('1').optional().catch(undefined),
  seq: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive()).optional().catch(undefined),
  attack: z.enum(Object.keys(attacks) as [keyof typeof attacks, ...(keyof typeof attacks)[]]).optional().catch(undefined),
});

function Verification({ result }: { result: VerifyResult }) {
  return result.ok
    ? <p className="font-semibold">Verification passed</p>
    : <p className="font-semibold tabular-nums">Break detected at seq {result.firstBadSeq} ({result.kind})</p>;
}

export default async function IntegrityPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { verify, seal, seq, attack } = searchSchema.parse(await searchParams);
  const demo = env.DEMO_MODE === '1';
  const { db, signingKey } = await getApp();
  const sealed = demo && seal ? await checkpointHead(db, tenantId, signingKey) : undefined;
  const { head, eventCount, checkpoints, keys, lastCheckpointAgeSec } = await getIntegritySummary(tenantId);
  const newerEvents = Math.max(0, (head?.seq ?? 0) - (checkpoints[0]?.seq ?? 0));
  const startedAt = performance.now();
  const verified = verify ? await verifyStoredChain(db, tenantId) : undefined;
  const verifyMs = (performance.now() - startedAt).toFixed(2);
  const simulation = demo && attack
    ? seq ? await simulateTamper(db, tenantId, seq, attack) : { message: 'Enter a valid event sequence.' }
    : undefined;

  return (
    <div className="space-y-7">
      <header className="space-y-2">
        <h1 className={titleClass}>Chain integrity</h1>
        <p className="text-muted">Verify the append-only decision log for the synthetic Northbeam Supplies tenant.</p>
      </header>
      <section className={`${panelClass} space-y-4`}>
        <h2 className={sectionTitleClass}>Stored chain</h2>
        <dl className="grid gap-4 tabular-nums sm:grid-cols-2">
          <Field label="Chain head">{head ? <>Seq {head.seq} · <Hash value={head.hash} /></> : 'No events yet'}</Field>
          <Field label="Event count">{eventCount}</Field>
          <Field label="Signing key IDs">{keys.length ? keys.map((key) => key.key_id).join(', ') : 'No keys registered'}</Field>
          <Field label="Latest checkpoint age">{lastCheckpointAgeSec === null ? 'No checkpoints yet' : `${lastCheckpointAgeSec} s`}</Field>
        </dl>
        <div className="flex flex-wrap gap-3">
          <form method="get" action="/integrity">
            <button type="submit" name="verify" value="1" className={buttonClass}>Verify now</button>
          </form>
          {demo && (
            <form method="get" action="/integrity">
              <button type="submit" name="seal" value="1" className={buttonClass}>Seal head now</button>
            </form>
          )}
        </div>
        {sealed !== undefined && (
          <p className="font-medium tabular-nums">{sealed ? <>Signed checkpoint at seq {sealed.seq} · <Hash value={sealed.head_hash} /></> : 'The chain is empty. Add events before sealing the head.'}</p>
        )}
        {verified && (
          <div className="space-y-1 border-l border-accent pl-3">
            <Verification result={verified} />
            <p className="text-sm text-muted tabular-nums">{verified.checked} events checked · {verifyMs} ms</p>
          </div>
        )}
      </section>
      <section className={`${panelClass} space-y-3 border-l-accent`}>
        <h2 className={sectionTitleClass}>Stated limits</h2>
        <ol className="list-decimal space-y-3 pl-5">
          <li>
            Tampering after the last checkpoint is caught only by a signed head taken earlier and held elsewhere
            (a previously exported pack or an externally anchored checkpoint).
            <strong className="mt-1 block tabular-nums">{newerEvents} events are newer than the last checkpoint</strong>
          </li>
          <li>A rewrite that re-hashes everything after seq k is reported at the first signed checkpoint at or after k, not at k.</li>
          <li>Database triggers stop the app role and mistakes, not a database owner: owner-level changes are detected, not prevented.</li>
        </ol>
      </section>
      <section className="space-y-3">
        <h2 className={sectionTitleClass}>Recent checkpoints</h2>
        {checkpoints.length ? (
          <ol className="grid gap-3" role="list">
            {checkpoints.map((checkpoint) => (
              <li className={panelClass} key={checkpoint.seq}>
                <dl className="grid gap-3 text-sm tabular-nums sm:grid-cols-[3rem_2fr_2fr_1fr]">
                  <Field label="Seq">{checkpoint.seq}</Field>
                  <Field label="Signed at"><UtcTime value={checkpoint.signed_at} /></Field>
                  <Field label="Key ID">{checkpoint.key_id}</Field>
                  <Field label="Head hash"><Hash value={checkpoint.head_hash} /></Field>
                </dl>
              </li>
            ))}
          </ol>
        ) : <p className={panelClass}>No checkpoints have been signed.</p>}
      </section>
      {demo && (
        <section className={`${panelClass} space-y-4`}>
          <h2 className={sectionTitleClass}>Demo tamper simulation</h2>
          <p className="text-muted">Each simulation changes an in-memory copy only. The stored log is append-only and is never changed by this form.</p>
          {head ? (
            <form action="/integrity" method="get" className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1 text-sm font-medium">
                  Event sequence
                  <input className={controlClass} type="number" name="seq" min={1} max={head.seq} step={1} defaultValue={seq ?? 1} required />
                </label>
                <label className="grid gap-1 text-sm font-medium">
                  Attack
                  <select className={controlClass} name="attack" defaultValue={attack}>
                    {Object.entries(attacks).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select>
                </label>
              </div>
              <p className="text-sm text-muted">Forgery targets the latest checkpoint. Tail truncation needs a signed checkpoint after the selected sequence to be detected.</p>
              <button type="submit" className={buttonClass}>Run simulation</button>
            </form>
          ) : <p>Add events in the demo to run a simulation.</p>}
          {simulation && (
            <div className="space-y-1 border-l border-accent pl-3">
              {'result' in simulation ? (
                <>
                  {simulation.result.ok ? <p className="font-semibold">No break detected</p> : <Verification result={simulation.result} />}
                  <p className="text-sm text-muted tabular-nums">Expected break at seq {simulation.expectedSeq}</p>
                  {simulation.result.ok && <p className="text-sm">No signed checkpoint covers the removed events.</p>}
                </>
              ) : <p>{simulation.message}</p>}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
