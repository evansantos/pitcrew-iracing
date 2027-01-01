CREATE TABLE "track_outlines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"track_id" integer NOT NULL,
	"config_name" text NOT NULL,
	"length_meters" double precision NOT NULL,
	"version" integer NOT NULL,
	"points" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "track_outlines_length_meters_positive" CHECK ("track_outlines"."length_meters" > 0)
);
--> statement-breakpoint
ALTER TABLE "track_outlines" ADD CONSTRAINT "track_outlines_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "track_outlines_owner_track_config_uidx" ON "track_outlines" USING btree ("owner_user_id","track_id","config_name");