-- Links made before this migration had no expiry or cap. They expire at once.
ALTER TABLE "share_links" ADD COLUMN "expires_at" timestamp with time zone NOT NULL DEFAULT now();--> statement-breakpoint
ALTER TABLE "share_links" ALTER COLUMN "expires_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "share_links" ADD COLUMN "max_viewers" integer NOT NULL DEFAULT 10;--> statement-breakpoint
ALTER TABLE "share_links" ALTER COLUMN "max_viewers" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_max_viewers_range" CHECK ("share_links"."max_viewers" between 1 and 25);
