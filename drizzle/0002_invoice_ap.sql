-- Northbeam Supplies AP demo (lead-owned): approvals and the synthetic AP ledger.
-- postInvoice() in src/lib/invoice/posting.ts is the only code path that writes ap_postings/ap_entries.
-- Approvals are single-use (used_at NULL -> timestamp once); postings and entries are append-only;
-- every posting is a balanced Dr Expense / Cr Accounts payable entry (checked at commit).
CREATE TABLE ap_approvals (
  approval_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  decision_id text NOT NULL,
  invoice_key text NOT NULL,
  reviewer text NOT NULL,
  approved_values jsonb NOT NULL,
  values_sha256 text NOT NULL,
  acknowledged_flags jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamp(3) with time zone NOT NULL DEFAULT now(),
  used_at timestamp(3) with time zone
);
--> statement-breakpoint
CREATE INDEX ap_approvals_tenant_invoice_idx ON ap_approvals (tenant_id, invoice_key);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tb_ap_approvals_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.used_at IS NULL AND NEW.used_at IS NOT NULL
     AND NEW.approval_id = OLD.approval_id AND NEW.tenant_id = OLD.tenant_id AND NEW.decision_id = OLD.decision_id
     AND NEW.invoice_key = OLD.invoice_key AND NEW.reviewer = OLD.reviewer
     AND NEW.approved_values = OLD.approved_values AND NEW.values_sha256 = OLD.values_sha256
     AND NEW.acknowledged_flags = OLD.acknowledged_flags AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'tracebook: % on ap_approvals is not allowed (approvals are single-use and immutable)', TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER ap_approvals_guard BEFORE UPDATE OR DELETE ON ap_approvals FOR EACH ROW EXECUTE FUNCTION tb_ap_approvals_guard();
--> statement-breakpoint
CREATE TRIGGER ap_approvals_no_truncate BEFORE TRUNCATE ON ap_approvals FOR EACH STATEMENT EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
CREATE TABLE ap_postings (
  posting_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  idempotency_key text NOT NULL,
  approval_id text NOT NULL REFERENCES ap_approvals(approval_id),
  decision_id text NOT NULL,
  vendor_id text NOT NULL,
  invoice_no text NOT NULL,
  invoice_date date NOT NULL,
  currency text NOT NULL,
  total_cents bigint NOT NULL CHECK (total_cents > 0),
  po_ref text,
  posted_at timestamp(3) with time zone NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (approval_id)
);
--> statement-breakpoint
CREATE TABLE ap_entries (
  posting_id text NOT NULL REFERENCES ap_postings(posting_id),
  line_no integer NOT NULL,
  account text NOT NULL CHECK (account IN ('expense', 'accounts_payable')),
  debit_cents bigint NOT NULL CHECK (debit_cents >= 0),
  credit_cents bigint NOT NULL CHECK (credit_cents >= 0),
  CHECK ((debit_cents = 0) <> (credit_cents = 0)),
  PRIMARY KEY (posting_id, line_no)
);
--> statement-breakpoint
CREATE TRIGGER ap_postings_append_only BEFORE UPDATE OR DELETE ON ap_postings FOR EACH ROW EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
CREATE TRIGGER ap_postings_no_truncate BEFORE TRUNCATE ON ap_postings FOR EACH STATEMENT EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
CREATE TRIGGER ap_entries_append_only BEFORE UPDATE OR DELETE ON ap_entries FOR EACH ROW EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
CREATE TRIGGER ap_entries_no_truncate BEFORE TRUNCATE ON ap_entries FOR EACH STATEMENT EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
-- Balanced entry, checked at commit: debits = credits = posting total, at least two lines.
CREATE OR REPLACE FUNCTION tb_ap_posting_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d bigint; c bigint; n integer; t bigint;
BEGIN
  SELECT coalesce(sum(debit_cents), 0), coalesce(sum(credit_cents), 0), count(*) INTO d, c, n
    FROM ap_entries WHERE posting_id = NEW.posting_id;
  SELECT total_cents INTO t FROM ap_postings WHERE posting_id = NEW.posting_id;
  IF n < 2 OR d <> c OR d <> t THEN
    RAISE EXCEPTION 'tracebook: posting % is not balanced (debits %, credits %, total %)', NEW.posting_id, d, c, t
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ap_postings_balanced AFTER INSERT ON ap_postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION tb_ap_posting_balanced();
