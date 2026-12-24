ALTER TABLE "roles" ADD COLUMN "max_discount" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "shifts" ADD COLUMN "counted_methods" jsonb;--> statement-breakpoint
-- Принимать оплату и закрывать в долг раньше мог любой. Теперь это права: оставляем их тем, кто ведёт кассу.
UPDATE "roles" SET "permissions" = "permissions" || '["receipt.pay","receipt.debt"]'::jsonb
WHERE NOT "is_owner" AND NOT ("permissions" @> '["receipt.pay"]'::jsonb)
  AND ("permissions" @> '["shift.open_close"]'::jsonb OR "permissions" @> '["shift.cash_movement"]'::jsonb OR "permissions" @> '["receipt.refund"]'::jsonb);--> statement-breakpoint
-- Скидку больше 20 % без ПИН-кода администратора даёт только тот, у кого есть доступ к панели.
UPDATE "roles" SET "max_discount" = 20 WHERE NOT "is_owner" AND NOT "panel_access";
