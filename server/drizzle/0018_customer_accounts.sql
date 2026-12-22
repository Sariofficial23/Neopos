CREATE TABLE "customer_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint DEFAULT 0 NOT NULL,
	"receipt_id" uuid,
	"receipt_number" integer,
	"shift_id" uuid,
	"method" jsonb,
	"note" text,
	"user_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_operations" ADD CONSTRAINT "customer_operations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_operations" ADD CONSTRAINT "customer_operations_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_ops_customer_idx" ON "customer_operations" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "customer_ops_tenant_idx" ON "customer_operations" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "customer_ops_receipt_idx" ON "customer_operations" USING btree ("receipt_id");--> statement-breakpoint
-- «Баланс клиента»: способ оплаты для долговых счетов — у каждого заведения один. Id вычисляется из id заведения,
-- чтобы в облаке и на главном терминале это была одна и та же строка.
INSERT INTO "payment_methods" ("id", "tenant_id", "kind", "name", "active", "sort")
SELECT overlay(overlay(md5('balance:' || t."id"::text) placing '4' from 13 for 1) placing '8' from 17 for 1)::uuid, t."id", 'balance', '{"uz":"Mijoz balansi","ru":"Баланс клиента"}'::jsonb, true, 100
FROM "tenants" t
WHERE NOT EXISTS (SELECT 1 FROM "payment_methods" p WHERE p."tenant_id" = t."id" AND p."kind" = 'balance');
