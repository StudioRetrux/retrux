import { perfDb } from "./db";

/**
 * Hero field telemetry sink (app/hero/telemetry.ts). One row per beacon; query e.g.
 *   select at, kind, data->>'fps' fps, data->>'gpuMB' gpu, ua from hero_perf where session = '…' order by at;
 * No IP is stored; the country comes from Vercel's geo header. Only pages served from retrux.com are logged (user, 29 Nov): reports
 * from localhost, previews or anywhere else are accepted and dropped. The client checks the host too (telemetry.ts LOG_HOSTS).
 */
const LOG_HOSTS = new Set(["retrux.com", "www.retrux.com"]);
const KINDS = new Set(["start", "beat", "end", "lost", "fail"]);

const host = (u: string | null) => {
  try {
    return u ? new URL(u).hostname : "";
  } catch {
    return "";
  }
};

export async function POST(req: Request) {
  if (!LOG_HOSTS.has(host(req.headers.get("origin")) || host(req.headers.get("referer")))) return new Response(null, { status: 204 });
  const text = await req.text();
  if (text.length > 8192) return new Response(null, { status: 413 });
  let b: { session?: unknown; kind?: unknown; t?: unknown; data?: unknown };
  try {
    b = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (typeof b.session !== "string" || b.session.length > 32 || !KINDS.has(b.kind as string) || typeof b.data !== "object" || !b.data)
    return new Response(null, { status: 400 });
  const db = perfDb();
  if (!db) return new Response(null, { status: 204 }); // no DB linked (local dev): drop silently
  const { sql, ready } = db;
  await ready;
  // One round trip: store the report and ask whether a /dash detail page is watching this session.
  const [{ watched }] = await sql`with ins as (insert into hero_perf (session, kind, t, ua, country, data) values (
    ${b.session}, ${b.kind}, ${Number.isFinite(b.t) ? Math.round(b.t as number) : null},
    ${req.headers.get("user-agent")?.slice(0, 400) ?? null}, ${req.headers.get("x-vercel-ip-country")}, ${JSON.stringify(b.data)}))
    select exists (select 1 from hero_watch where session = ${b.session} and until > now()) watched`;
  // Beats read the reply: the next beat in 1 s while watched, else 10 s (app/hero/telemetry.ts).
  return b.kind === "beat" ? Response.json({ interval: watched ? 1000 : 10000 }) : new Response(null, { status: 204 });
}
