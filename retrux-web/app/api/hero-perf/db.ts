import { neon } from "@neondatabase/serverless";

let ready: Promise<unknown> | null = null;

/** Neon client for the hero_perf table, or null when no database is linked (local dev). Lazy: `next build` runs without it. */
export function perfDb() {
  if (!process.env.DATABASE_URL) return null;
  const sql = neon(process.env.DATABASE_URL);
  // ponytail: the table is created on first use; a migration tool when the schema grows past one table
  ready ??= sql`create table if not exists hero_perf (
    id bigserial primary key, at timestamptz not null default now(), session text not null, kind text not null,
    t integer, ua text, country text, data jsonb not null)`
    // One row per visitor-second: the dash reads by session and by time window.
    .then(() => sql`create index if not exists hero_perf_session_at on hero_perf (session, at)`)
    .then(() => sql`create index if not exists hero_perf_at on hero_perf (at)`)
    // Sessions someone is watching on /dash/s/<id>: their beats go per-second until `until` passes.
    .then(() => sql`create table if not exists hero_watch (session text primary key, until timestamptz not null)`);
  return { sql, ready };
}
