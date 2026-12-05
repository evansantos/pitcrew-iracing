CREATE TABLE "incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"lap_number" integer NOT NULL,
	"incident_type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incidents_lap_number_nonnegative" CHECK ("incidents"."lap_number" >= 0)
);
--> statement-breakpoint
CREATE TABLE "laps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"lap_number" integer NOT NULL,
	"lap_time_seconds" double precision NOT NULL,
	"fuel_used_liters" double precision,
	"is_valid" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "laps_lap_number_nonnegative" CHECK ("laps"."lap_number" >= 0),
	CONSTRAINT "laps_lap_time_seconds_positive" CHECK ("laps"."lap_time_seconds" > 0),
	CONSTRAINT "laps_fuel_used_liters_nonnegative" CHECK ("laps"."fuel_used_liters" >= 0)
);
--> statement-breakpoint
CREATE TABLE "pit_stops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"lap_number" integer NOT NULL,
	"pit_in_at" timestamp with time zone NOT NULL,
	"pit_out_at" timestamp with time zone,
	"fuel_added_liters" double precision,
	"tires_changed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pit_stops_lap_number_nonnegative" CHECK ("pit_stops"."lap_number" >= 0),
	CONSTRAINT "pit_stops_fuel_added_liters_nonnegative" CHECK ("pit_stops"."fuel_added_liters" >= 0)
);
--> statement-breakpoint
CREATE TABLE "relay_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relay_devices_id_owner_user_id_key" UNIQUE("id","owner_user_id")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"relay_device_id" uuid,
	"track_name" text NOT NULL,
	"car_name" text NOT NULL,
	"session_type" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"recording_object_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_id_owner_user_id_key" UNIQUE("id","owner_user_id")
);
--> statement-breakpoint
CREATE TABLE "share_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "share_links_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "stints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"stint_number" integer NOT NULL,
	"started_on_lap" integer NOT NULL,
	"ended_on_lap" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stints_ended_on_lap_after_start" CHECK ("stints"."ended_on_lap" >= "stints"."started_on_lap")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"clerk_subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_clerk_subject_unique" UNIQUE("clerk_subject")
);
--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_session_owner_fk" FOREIGN KEY ("session_id","owner_user_id") REFERENCES "public"."sessions"("id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "laps" ADD CONSTRAINT "laps_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "laps" ADD CONSTRAINT "laps_session_owner_fk" FOREIGN KEY ("session_id","owner_user_id") REFERENCES "public"."sessions"("id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pit_stops" ADD CONSTRAINT "pit_stops_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pit_stops" ADD CONSTRAINT "pit_stops_session_owner_fk" FOREIGN KEY ("session_id","owner_user_id") REFERENCES "public"."sessions"("id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relay_devices" ADD CONSTRAINT "relay_devices_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_relay_device_owner_fk" FOREIGN KEY ("relay_device_id","owner_user_id") REFERENCES "public"."relay_devices"("id","owner_user_id") ON DELETE SET NULL (relay_device_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_session_owner_fk" FOREIGN KEY ("session_id","owner_user_id") REFERENCES "public"."sessions"("id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stints" ADD CONSTRAINT "stints_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stints" ADD CONSTRAINT "stints_session_owner_fk" FOREIGN KEY ("session_id","owner_user_id") REFERENCES "public"."sessions"("id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "incidents_owner_user_id_idx" ON "incidents" USING btree ("owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "laps_session_id_lap_number_uidx" ON "laps" USING btree ("session_id","lap_number");--> statement-breakpoint
CREATE INDEX "laps_owner_user_id_idx" ON "laps" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "pit_stops_owner_user_id_idx" ON "pit_stops" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "relay_devices_owner_user_id_idx" ON "relay_devices" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "sessions_owner_user_id_idx" ON "sessions" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "share_links_owner_user_id_idx" ON "share_links" USING btree ("owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stints_session_id_stint_number_uidx" ON "stints" USING btree ("session_id","stint_number");--> statement-breakpoint
CREATE INDEX "stints_owner_user_id_idx" ON "stints" USING btree ("owner_user_id");