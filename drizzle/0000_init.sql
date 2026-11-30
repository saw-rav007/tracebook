CREATE TABLE "checkpoints" (
	"tenant_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"head_hash" "bytea" NOT NULL,
	"signed_at" timestamp(3) with time zone NOT NULL,
	"key_id" text NOT NULL,
	"signature" text NOT NULL,
	CONSTRAINT "checkpoints_tenant_id_seq_pk" PRIMARY KEY("tenant_id","seq")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"tenant_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"decision_id" text NOT NULL,
	"kind" text NOT NULL,
	"system_id" text NOT NULL,
	"system_version" text NOT NULL,
	"actor" text NOT NULL,
	"model" jsonb,
	"payload" jsonb NOT NULL,
	"payload_sha256" text NOT NULL,
	"occurred_at" timestamp(3) with time zone NOT NULL,
	"received_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"idempotency_key" text NOT NULL,
	"prev_hash" "bytea" NOT NULL,
	"hash" "bytea" NOT NULL,
	CONSTRAINT "events_tenant_id_seq_pk" PRIMARY KEY("tenant_id","seq"),
	CONSTRAINT "events_tenant_id_idempotency_key_unique" UNIQUE("tenant_id","idempotency_key"),
	CONSTRAINT "events_kind_check" CHECK ("events"."kind" in ('input', 'retrieval', 'model_call', 'tool_call', 'output', 'human_review', 'disclosure')),
	CONSTRAINT "events_seq_check" CHECK ("events"."seq" >= 1),
	CONSTRAINT "events_hash_length_check" CHECK (octet_length("events"."hash") = 32),
	CONSTRAINT "events_prev_hash_length_check" CHECK (octet_length("events"."prev_hash") = 32)
);
--> statement-breakpoint
CREATE TABLE "signing_keys" (
	"key_id" text PRIMARY KEY NOT NULL,
	"public_key_spki" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"api_key_id" text NOT NULL,
	"hmac_secret_ref" text NOT NULL,
	"redaction_rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hash_salt" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_api_key_id_unique" UNIQUE("api_key_id")
);
--> statement-breakpoint
ALTER TABLE "checkpoints" ADD CONSTRAINT "checkpoints_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoints" ADD CONSTRAINT "checkpoints_key_id_signing_keys_key_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."signing_keys"("key_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_tenant_decision_idx" ON "events" USING btree ("tenant_id","decision_id");--> statement-breakpoint
CREATE INDEX "events_tenant_received_idx" ON "events" USING btree ("tenant_id","received_at");