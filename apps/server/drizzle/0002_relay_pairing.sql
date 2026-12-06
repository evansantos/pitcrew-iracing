CREATE TABLE "relay_pairing_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relay_pairing_codes_code_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
ALTER TABLE "relay_devices" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "relay_devices" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "relay_devices" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "relay_pairing_codes" ADD CONSTRAINT "relay_pairing_codes_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "relay_pairing_codes_owner_user_id_idx" ON "relay_pairing_codes" USING btree ("owner_user_id");--> statement-breakpoint
ALTER TABLE "relay_devices" ADD CONSTRAINT "relay_devices_token_hash_unique" UNIQUE("token_hash");--> statement-breakpoint
ALTER TABLE "relay_devices" ADD CONSTRAINT "relay_devices_label_length" CHECK (char_length("relay_devices"."label") between 1 and 64);