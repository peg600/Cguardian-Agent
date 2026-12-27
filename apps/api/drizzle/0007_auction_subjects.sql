ALTER TABLE "app"."auctions" ADD COLUMN "subjects" text[] DEFAULT '{}'::text[] NOT NULL;
