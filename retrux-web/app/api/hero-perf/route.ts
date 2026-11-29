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
  await sql`insert into hero_perf (session, kind, t, ua, country, data) values (
    ${b.session}, ${b.kind}, ${Number.isFinite(b.t) ? Math.round(b.t as number) : null},
    ${req.headers.get("user-agent")?.slice(0, 400) ?? null}, ${req.headers.get("x-vercel-ip-country")}, ${JSON.stringify(b.data)})`;
  return new Response(null, { status: 204 });
}
