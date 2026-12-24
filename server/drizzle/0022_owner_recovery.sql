ALTER TABLE "tenants" ADD COLUMN "recovery_request" jsonb;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "recovery_hash" text;