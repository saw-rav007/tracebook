import { readEvents, type SqlRunner, type StoredEvent } from '@/lib/chain/store';
import { DEMO_TENANT } from '@/lib/tenants';
import type { CheckResult, CheckCode, CheckReport } from './checks';
import { scenariosByDecision } from './fixtures';
import { POSTING_SYSTEM } from './posting';
import { invoiceKey, invoiceValuesSchema, proposalSchema, type InvoiceValues, type PriorInvoice, type Proposal } from './types';

type InvoiceStatus = 'needs review' | 'approved' | 'posted' | 'rejected' | 'refused';

interface IntakeDecision {
  id: string;
  file: string;
  inputSeq?: number;
  completedSeq?: number;
  proposal?: Proposal;
  checks?: CheckReport;
  review?: 'approved' | 'rejected';
  approvalId?: string;
  approvedValues?: InvoiceValues;
  rejectionReason?: string;
  posted?: boolean;
  refusal?: string;
}

type ReadyInvoice = IntakeDecision & {
  inputSeq: number;
  completedSeq: number;
  proposal: Proposal;
  checks: CheckReport;
  status: InvoiceStatus;
};

async function readInvoiceEvents(db: SqlRunner, decisionId?: string) {
  return (await readEvents(db, DEMO_TENANT.id, { decisionId })).filter((event) =>
    event.system_id === POSTING_SYSTEM.id && scenariosByDecision.has(event.decision_id),
  );
}

export function applyInvoiceEvents(decisions: Map<string, IntakeDecision>, events: StoredEvent[]) {
  for (const event of events) {
    const scenario = scenariosByDecision.get(event.decision_id);
    const p = event.payload;
    if (!scenario || p === null || typeof p !== 'object' || Array.isArray(p)) continue;
    const entry = decisions.get(event.decision_id) ?? { id: event.decision_id, file: scenario.file };

    if (event.kind === 'input' && event.idempotency_key === `${entry.id}:input`) {
      entry.inputSeq = event.seq;
    } else if (event.kind === 'model_call' && event.idempotency_key === `${entry.id}:model_call`) {
      const proposal = proposalSchema.safeParse(p);
      if (proposal.success) entry.proposal = proposal.data;
    } else if (event.kind === 'tool_call' && p.tool === 'run_checks') {
      if (!Array.isArray(p.blocking) || !Array.isArray(p.flags) || !Array.isArray(p.results)) continue;
      const blocking = p.blocking as CheckCode[];
      const flags = p.flags as CheckCode[];
      entry.checks = {
        results: p.results as unknown as CheckResult[], postable: p.postable === true,
        blocking, flags, clean: blocking.length + flags.length === 0,
      };
    } else if (event.kind === 'output' && p.tool === 'run_checks' && p.status === 'needs_review') {
      entry.completedSeq = event.seq;
    } else if (event.kind === 'human_review') {
      if (p.outcome === 'rejected') {
        entry.review = 'rejected';
        entry.rejectionReason = typeof p.reason === 'string' ? p.reason : undefined;
        entry.refusal = undefined;
      }
      if ((p.outcome === 'approved' || p.outcome === 'approved_with_edits') && typeof p.approval_id === 'string') {
        entry.review = 'approved';
        entry.approvalId = p.approval_id;
        if (entry.proposal) {
          const edits = p.after && typeof p.after === 'object' && !Array.isArray(p.after) ? p.after : {};
          const approved = invoiceValuesSchema.safeParse({ ...entry.proposal.values, ...edits });
          if (approved.success) entry.approvedValues = approved.data;
        }
        entry.refusal = undefined;
      }
      if (p.outcome === 'approval_refused_by_code' && typeof p.reason === 'string') entry.refusal = p.reason;
    } else if (event.kind === 'output' && p.tool === 'post_invoice') {
      if (p.status === 'posted' || p.status === 'already_posted') entry.posted = true;
      if (p.status === 'refused' && typeof p.reason === 'string') entry.refusal = p.reason;
    }
    decisions.set(entry.id, entry);
  }
}

export async function readIntakeDecisions(db: SqlRunner, decisionId?: string) {
  const decisions = new Map<string, IntakeDecision>();
  applyInvoiceEvents(decisions, await readInvoiceEvents(db, decisionId));
  return decisions;
}

export function receivedHistory(decisions: ReadonlyMap<string, IntakeDecision>, decisionId: string, beforeSeq: number): PriorInvoice[] {
  return [...decisions.values()].flatMap(({ id, inputSeq, proposal }) => {
    if (id === decisionId || !inputSeq || inputSeq >= beforeSeq || !proposal) return [];
    const { vendor_id, invoice_no, date, total_cents } = proposal.values;
    return [{ key: invoiceKey(proposal.values), vendor_id, invoice_no, date, total_cents }];
  });
}

export function readyInvoices(decisions: ReadonlyMap<string, IntakeDecision>): ReadyInvoice[] {
  const invoices: ReadyInvoice[] = [];
  for (const entry of decisions.values()) {
    const { inputSeq, completedSeq, proposal, checks } = entry;
    if (!inputSeq || !completedSeq || !proposal || !checks) continue;
    const status = entry.posted ? 'posted' : entry.review === 'rejected' ? 'rejected'
      : entry.refusal ? 'refused' : entry.review === 'approved' ? 'approved' : 'needs review';
    invoices.push({ ...entry, inputSeq, completedSeq, proposal, checks, status });
  }
  return invoices.sort((a, b) => b.completedSeq - a.completedSeq);
}

export function inReviewQueue(invoice: ReadyInvoice) {
  return !invoice.review && !invoice.posted;
}
