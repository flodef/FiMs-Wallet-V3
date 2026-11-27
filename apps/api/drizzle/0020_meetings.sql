CREATE TABLE "meetings" (
	"audio_bytes" bigint,
	"audio_file" text,
	"audio_mime" text,
	"audio_sha256" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"date" date NOT NULL,
	"duration_sec" integer,
	"id" serial PRIMARY KEY NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"title" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
