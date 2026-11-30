-- Append-only enforcement (lead-owned). Events, checkpoints and signing keys can be inserted, never
-- changed or removed. Corrections are new events. These triggers protect against application bugs
-- and ordinary roles; a table owner/superuser can still disable triggers, which is why the chain and
-- signed checkpoints exist (see RUNBOOK.md: least-privilege roles, WORM storage upgrade path).
CREATE OR REPLACE FUNCTION tb_refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'tracebook: % on % is not allowed: the log is append-only (record a correction event instead)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON events FOR EACH STATEMENT EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
CREATE TRIGGER checkpoints_append_only BEFORE UPDATE OR DELETE ON checkpoints FOR EACH ROW EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
CREATE TRIGGER checkpoints_no_truncate BEFORE TRUNCATE ON checkpoints FOR EACH STATEMENT EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
-- Signing keys: never deleted (old checkpoints must stay verifiable); the only allowed update is
-- retiring a key once (retired_at NULL -> timestamp), nothing else.
CREATE OR REPLACE FUNCTION tb_signing_keys_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
     AND NEW.key_id = OLD.key_id AND NEW.public_key_spki = OLD.public_key_spki AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'tracebook: % on signing_keys is not allowed (keys can only be retired)', TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER signing_keys_guard BEFORE UPDATE OR DELETE ON signing_keys FOR EACH ROW EXECUTE FUNCTION tb_signing_keys_guard();
--> statement-breakpoint
CREATE TRIGGER signing_keys_no_truncate BEFORE TRUNCATE ON signing_keys FOR EACH STATEMENT EXECUTE FUNCTION tb_refuse_change();
--> statement-breakpoint
-- An insert must extend the tenant's chain head: seq = head + 1 and prev_hash = head hash
-- (32 zero bytes for seq 1). Earlier rows of the same multi-row INSERT are visible here.
CREATE OR REPLACE FUNCTION tb_events_extend_head() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  head_seq bigint;
  head_hash bytea;
BEGIN
  SELECT seq, hash INTO head_seq, head_hash FROM events WHERE tenant_id = NEW.tenant_id ORDER BY seq DESC LIMIT 1;
  IF head_seq IS NULL THEN
    head_seq := 0;
    head_hash := '\x0000000000000000000000000000000000000000000000000000000000000000'::bytea;
  END IF;
  IF NEW.seq <> head_seq + 1 THEN
    RAISE EXCEPTION 'tracebook: seq % does not extend head % for tenant %', NEW.seq, head_seq, NEW.tenant_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.prev_hash <> head_hash THEN
    RAISE EXCEPTION 'tracebook: prev_hash of seq % does not match the chain head', NEW.seq
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER events_extend_head BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION tb_events_extend_head();
