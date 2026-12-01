ALTER TABLE "domains" ADD COLUMN "identified_chat_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "identity_key_hash" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "identity_key_prefix" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "identity_key_created_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "domains_identity_key_hash_idx" ON "domains" USING btree ("identity_key_hash");--> statement-breakpoint
CREATE TABLE "end_users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"domain_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"email" text,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "end_users" ADD CONSTRAINT "end_users_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "end_users_domain_external_id_idx" ON "end_users" USING btree ("domain_id","external_id");--> statement-breakpoint
CREATE INDEX "end_users_domain_id_idx" ON "end_users" USING btree ("domain_id");--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "end_user_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_end_user_id_end_users_id_fk" FOREIGN KEY ("end_user_id") REFERENCES "public"."end_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_end_user_id_idx" ON "conversations" USING btree ("end_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_open_end_user_idx" ON "conversations" USING btree ("end_user_id") WHERE "end_user_id" IS NOT NULL AND "status" IN ('active', 'escalated');
