ALTER TABLE "users" ADD COLUMN "locale" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "units" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_locale_known" CHECK ("users"."locale" in ('en', 'pt-BR'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_units_known" CHECK ("users"."units" in ('metric', 'imperial'));