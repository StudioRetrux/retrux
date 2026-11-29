import { neon } from "@neondatabase/serverless";

let ready: Promise<unknown> | null = null;

/** Neon client for the hero_perf table, or null when no database is linked (local dev). Lazy: `next build` runs without it. */
export function perfDb() {
  if (!process.env.DATABASE_URL) return null;
  const sql = neon(process.env.DATABASE_URL);
  // ponytail: the table is created on first use; a migration tool when the schema grows past one table
  ready ??= sql`create table if not exists hero_perf (
    id bigserial primary key, at timestamptz not null default now(), session text not null, kind text not null,
    t integer, ua text, country text, data jsonb not null)`;
  return { sql, ready };
}
