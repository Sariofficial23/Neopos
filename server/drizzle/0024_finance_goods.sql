ALTER TABLE "finance_categories" ADD COLUMN "goods" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "finance_categories" SET "goods" = true WHERE "kind" = 'expense' AND "parent_id" IS NULL AND "name" IN ('Продукты', 'продукты', 'ПРОДУКТЫ', 'Mahsulotlar', 'mahsulotlar', 'MAHSULOTLAR');
