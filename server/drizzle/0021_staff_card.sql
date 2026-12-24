ALTER TABLE "users" ADD COLUMN "card_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "users_card_uq" ON "users" USING btree ("tenant_id","card_hash");