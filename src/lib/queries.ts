import 'server-only';
import { sql } from 'drizzle-orm';
import { getApp } from '@/lib/app';
import type { JsonValue } from '@/lib/canonical';
import type { Checkpoint } from '@/lib/chain/core';
import { readEvents, readPublicKeys, type StoredEvent } from '@/lib/chain/store';
import { DEMO_TENANT } from '@/lib/tenants';

export const decisionStatuses = [
  'posted', 'rejected', 'refused_by_code', 'approved', 'needs_review', 'received',
] as const;
export type DecisionStatus = typeof decisionStatuses[number];

interface DecisionFilters {
  system?: string;
  outcome?: DecisionStatus;
  overridden?: boolean;
  from?: string;
  to?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}

interface DecisionRow {
  decision_id: string;
  system_id: string;
  system_version: string;
  first_at: string;
  last_at: string;
  events: number;
  status: DecisionStatus;
  vendor: string | null;
  total_cents: string | null;
  overridden: boolean;
  reviewed: boolean;
}

function rowsOf<T>(result: unknown): T[] {
  const value = result as T[] | { rows: T[] };
  return Array.isArray(value) ? value : value.rows;
}

export function invoiceCents(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+$/.test(value))) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export async function listDecisions({
  system, outcome, overridden, from, to, q, page = 1, pageSize = 25,
}: DecisionFilters = {}) {
  const { db } = await getApp();
  const range = sql`TRUE
    ${from ? sql`AND occurred_at >= ${from + 'T00:00:00Z'}::timestamptz` : sql``}
    ${to ? sql`AND occurred_at < (${to}::date + 1)::timestamp AT TIME ZONE 'UTC'` : sql``}`;
  // Aggregate the entire decision before filtering by status or by an event's date.
  const [result] = rowsOf<{ rows: DecisionRow[]; total: number }>(await db.execute(sql`
    WITH decisions AS (
      SELECT decision_id,
        (array_agg(system_id ORDER BY seq DESC))[1] AS system_id,
        (array_agg(system_version ORDER BY seq DESC))[1] AS system_version,
        min(occurred_at) AS first_at, max(occurred_at) AS last_at,
        max(seq) AS last_seq, count(*) AS events,
        CASE
          WHEN bool_or(kind = 'output' AND payload->>'tool' = 'post_invoice' AND payload->>'status' = 'posted') THEN 'posted'
          WHEN bool_or(kind = 'human_review' AND payload->>'action' = 'reject') THEN 'rejected'
          WHEN bool_or((kind = 'human_review' AND payload->>'outcome' = 'approval_refused_by_code')
            OR (kind = 'output' AND payload->>'tool' = 'post_invoice' AND payload->>'status' = 'refused')) THEN 'refused_by_code'
          WHEN bool_or(kind = 'human_review' AND jsonb_typeof(payload->'approval_id') = 'string') THEN 'approved'
          WHEN bool_or(kind = 'output' AND payload->>'tool' = 'run_checks') THEN 'needs_review'
          ELSE 'received'
        END AS status,
        (array_agg(payload->'values'->>'vendor_id' ORDER BY seq DESC) FILTER (WHERE kind = 'model_call'))[1] AS vendor,
        (array_agg(payload->'values'->>'total_cents' ORDER BY seq DESC) FILTER (WHERE kind = 'model_call'))[1] AS total_cents,
        bool_or(CASE WHEN kind = 'human_review' AND jsonb_typeof(payload->'changed_fields') = 'array'
          THEN jsonb_array_length(payload->'changed_fields') > 0 ELSE FALSE END) AS overridden,
        bool_or(kind = 'human_review') AS reviewed
      FROM events WHERE tenant_id = ${DEMO_TENANT.id}
        ${q ? sql`AND strpos(lower(decision_id), lower(${q})) > 0` : sql``}
      GROUP BY decision_id
      HAVING bool_or(${range})
    ), filtered AS (
      SELECT * FROM decisions WHERE TRUE
        ${system ? sql`AND system_id = ${system}` : sql``}
        ${outcome ? sql`AND status = ${outcome}` : sql``}
        ${overridden !== undefined ? sql`AND overridden = ${overridden}` : sql``}
    ), paged AS (
      SELECT * FROM filtered ORDER BY last_at DESC, last_seq DESC
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    )
    SELECT coalesce(jsonb_agg(to_jsonb(paged) - 'last_seq' ORDER BY last_at DESC, last_seq DESC), '[]'::jsonb) AS rows,
      (SELECT count(*) FROM filtered)::int AS total
    FROM paged`));
  return {
    total: result.total,
    rows: result.rows.map((row) => ({ ...row, total_cents: invoiceCents(row.total_cents) })),
  };
}

export async function listDecisionSystems() {
  const { db } = await getApp();
  const result = await db.execute(sql`
    SELECT DISTINCT system_id FROM events WHERE tenant_id = ${DEMO_TENANT.id} ORDER BY system_id`);
  return rowsOf<{ system_id: string }>(result).map(({ system_id }) => system_id);
}

export async function getDecision(id: string) {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) return null;
  const { db } = await getApp();
  const events = await readEvents(db, DEMO_TENANT.id, { decisionId: id });
  return events.length ? events : null;
}

export function payloadFields(payload: JsonValue) {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, JsonValue | undefined>
    : {};
}

export function decisionStatus(events: StoredEvent[]): DecisionStatus {
  const seen = new Set<DecisionStatus>();
  for (const { kind, payload } of events) {
    const p = payloadFields(payload);
    if (kind === 'output' && p.tool === 'post_invoice' && p.status === 'posted') seen.add('posted');
    if (kind === 'human_review' && p.action === 'reject') seen.add('rejected');
    if ((kind === 'human_review' && p.outcome === 'approval_refused_by_code')
      || (kind === 'output' && p.tool === 'post_invoice' && p.status === 'refused')) seen.add('refused_by_code');
    if (kind === 'human_review' && typeof p.approval_id === 'string') seen.add('approved');
    if (kind === 'output' && p.tool === 'run_checks') seen.add('needs_review');
  }
  return decisionStatuses.find((status) => seen.has(status)) ?? 'received';
}

export async function getIntegritySummary(tenantId: string) {
  const { db } = await getApp();
  const [summary, keys] = await Promise.all([
    db.execute(sql`
      WITH head AS (
        SELECT seq, encode(hash, 'hex') AS hash FROM events
        WHERE tenant_id = ${tenantId} ORDER BY seq DESC LIMIT 1
      ), recent AS (
        SELECT tenant_id, seq, encode(head_hash, 'hex') AS head_hash, key_id, signature,
          to_char(signed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS signed_at
        FROM checkpoints WHERE tenant_id = ${tenantId} ORDER BY seq DESC LIMIT 10
      )
      SELECT (SELECT to_jsonb(head) FROM head) AS head,
        (SELECT count(*) FROM events WHERE tenant_id = ${tenantId}) AS event_count,
        (SELECT coalesce(jsonb_agg(recent ORDER BY seq DESC), '[]'::jsonb) FROM recent) AS checkpoints`),
    readPublicKeys(db),
  ]);
  const [{ head, event_count, checkpoints }] = rowsOf<{
    head: { seq: number; hash: string } | null;
    event_count: string | number;
    checkpoints: Checkpoint[];
  }>(summary);
  return {
    head,
    eventCount: Number(event_count),
    checkpoints,
    keys,
    lastCheckpointAgeSec: checkpoints[0]
      ? Math.max(0, Math.floor((Date.now() - Date.parse(checkpoints[0].signed_at)) / 1000))
      : null,
  };
}
