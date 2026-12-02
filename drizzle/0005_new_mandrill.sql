CREATE TABLE "graph_snapshots" (
	"key" text PRIMARY KEY NOT NULL,
	"graph" jsonb NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL
);
