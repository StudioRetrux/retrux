import type { Metadata } from "next";
import { connection } from "next/server";
import { perfDb } from "../api/hero-perf/db";

export const metadata: Metadata = { title: "Retrux · hero perf", robots: { index: false, follow: false } };

type Session = {
  session: string;
  started: string;
  last_at: string;
  dur_s: number | null;
  ended: boolean;
  lost: boolean;
  failed: boolean;
  live: boolean;
  country: string | null;
  ua: string | null;
  spec: Record<string, any> | null;
  last: Record<string, any> | null;
  fps: number | null;
  p95: number | null;
  gpu_mb: number | null;
  heap_mb: number | null;
  jank: number | null;
  long_share: number | null;
};

const DAYS = 7;

/** One row per session over the window: device spec from its first beacon, worst-case memory and median frame rate from its beats. */
async function load() {
  const db = perfDb();
  if (!db) return null;
  await db.ready;
  return (await db.sql`
    select session, min(at) started, max(at) last_at, round(max(t) / 1000.0) dur_s,
      bool_or(kind = 'end') ended, bool_or(kind = 'lost') lost, bool_or(kind = 'fail') failed,
      max(at) > now() - interval '90 seconds' live, max(country) country, max(ua) ua,
      (array_agg(data order by at) filter (where kind in ('start', 'fail')))[1] spec,
      (array_agg(data order by at desc) filter (where kind in ('beat', 'end', 'lost')))[1] last,
      percentile_cont(0.5) within group (order by (data->>'fps')::float) filter (where kind <> 'start' and data ? 'fps') fps,
      max((data->>'frameP95')::float) p95, max((data->>'gpuPeakMB')::int) gpu_mb, max((data->>'heapMB')::int) heap_mb,
      sum((data->>'jank')::int) jank, max((data->>'longTaskShare')::float) long_share
    from hero_perf where at > now() - make_interval(days => ${DAYS})
    group by session order by started desc limit 500`) as Session[];
}

/** "Chrome 142 · Windows", "Safari · iPhone" from the user agent: enough to tell devices apart in a table. */
function shortUa(ua: string | null) {
  if (!ua) return "?";
  const browser = /Edg\/(\d+)/.exec(ua) ? `Edge ${/Edg\/(\d+)/.exec(ua)![1]}` : /Firefox\/(\d+)/.exec(ua) ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`
    : /Chrome\/(\d+)/.exec(ua) ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}` : /Version\/([\d.]+).*Safari/.exec(ua) ? `Safari ${/Version\/([\d.]+)/.exec(ua)![1]}` : "other";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS"
    : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "?";
  return `${browser} · ${os}`;
}

const status = (s: Session) =>
  s.failed ? ["no WebGL", "bad"] : s.lost ? ["context lost", "bad"] : s.ended ? ["ok", "ok"] : s.live ? ["live", "live"] : ["no end (froze/killed?)", "warn"];

const n = (v: number | null | undefined, d = 0) => (v == null ? "–" : Number(v).toFixed(d));

export default async function Dash() {
  await connection();
  const rows = await load().catch((e: unknown) => String(e));

  return (
    <div style={{ position: "fixed", inset: 0, overflow: "auto", userSelect: "text", WebkitUserSelect: "text", background: "#0e1217", color: "#d8dee6", font: "13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace", padding: "24px 28px" }}>
      <style>{`
        .dash table { border-collapse: collapse; width: 100%; margin: 8px 0 32px; }
        .dash th, .dash td { text-align: left; padding: 5px 10px; border-bottom: 1px solid #1f2731; white-space: nowrap; vertical-align: top; }
        .dash th { color: #7d8b9b; font-weight: 500; position: sticky; top: -24px; background: #0e1217; }
        .dash tr:hover td { background: #151b23; }
        .dash .ok { color: #7fd1a0 } .dash .warn { color: #f0c36a } .dash .bad { color: #ff7a7a } .dash .live { color: #7ab8ff }
        .dash .tiles { display: flex; gap: 12px; flex-wrap: wrap; margin: 16px 0 28px; }
        .dash .tile { background: #151b23; border-radius: 8px; padding: 12px 16px; min-width: 150px; }
        .dash .tile b { display: block; font-size: 22px; color: #fff; font-weight: 500; }
        .dash h2 { font-size: 14px; color: #fff; font-weight: 500; margin: 0; }
        .dash .gpu { max-width: 340px; overflow: hidden; text-overflow: ellipsis; }
      `}</style>
      <div className="dash">
        <h1 style={{ fontSize: 18, fontWeight: 500, margin: "0 0 4px", color: "#fff" }}>Hero field performance</h1>
        <div style={{ color: "#7d8b9b" }}>
          Last {DAYS} days, newest first. CPU / GPU utilisation is not exposed by browsers: “long tasks” is the share of time the main
          thread was blocked, frame times and render scale stand in for GPU load, GPU MB is the engine’s own allocation tally (a lower bound).
        </div>
        {rows === null ? (
          <p className="warn">No database linked (DATABASE_URL is unset). Beacons are being dropped.</p>
        ) : typeof rows === "string" ? (
          <p className="bad">Database error: {rows}</p>
        ) : (
          <Body rows={rows} />
        )}
      </div>
    </div>
  );
}

function Body({ rows }: { rows: Session[] }) {
  const count = (f: (s: Session) => boolean) => rows.filter(f).length;
  const groups = new Map<string, Session[]>();
  for (const s of rows) {
    const k = `${s.spec?.gpu ?? "(no WebGL)"}|${s.last?.tier ?? s.spec?.tier ?? "–"}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  const median = (v: (number | null)[]) => {
    const a = v.filter((x): x is number => x != null).sort((x, y) => x - y);
    return a.length ? a[Math.floor(a.length / 2)] : null;
  };
  const max = (v: (number | null)[]) => Math.max(...v.filter((x): x is number => x != null), -Infinity);

  return (
    <>
      <div className="tiles">
        <div className="tile"><b>{rows.length}</b>sessions</div>
        <div className="tile"><b className="warn">{count((s) => !s.ended && !s.live && !s.failed && !s.lost)}</b>no end (froze / killed?)</div>
        <div className="tile"><b className="bad">{count((s) => s.lost)}</b>WebGL context lost</div>
        <div className="tile"><b className="bad">{count((s) => s.failed)}</b>no WebGL 2</div>
        <div className="tile"><b>{n(median(rows.map((s) => s.fps)))}</b>median fps</div>
      </div>

      <h2>By GPU</h2>
      <table>
        <thead><tr><th>GPU</th><th>tier</th><th>sessions</th><th>median fps</th><th>worst p95 frame ms</th><th>max GPU MB</th><th>max JS heap MB</th><th>no end</th><th>lost</th></tr></thead>
        <tbody>
          {[...groups].sort((a, b) => b[1].length - a[1].length).map(([k, ss]) => {
            const [gpu, tier] = k.split("|");
            const mx = (v: number) => (v === -Infinity ? "–" : v.toFixed(0));
            return (
              <tr key={k}>
                <td className="gpu" title={gpu}>{gpu}</td><td>{tier}</td><td>{ss.length}</td>
                <td>{n(median(ss.map((s) => s.fps)))}</td><td>{mx(max(ss.map((s) => s.p95)))}</td>
                <td>{mx(max(ss.map((s) => s.gpu_mb)))}</td><td>{mx(max(ss.map((s) => s.heap_mb)))}</td>
                <td className={ss.some((s) => !s.ended && !s.live) ? "warn" : ""}>{ss.filter((s) => !s.ended && !s.live && !s.failed && !s.lost).length}</td>
                <td className={ss.some((s) => s.lost) ? "bad" : ""}>{ss.filter((s) => s.lost).length}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <h2>Sessions</h2>
      <table>
        <thead><tr><th>started (UTC)</th><th>status</th><th>browser</th><th>model</th><th>GPU</th><th>tier</th><th>screen</th><th>cores / RAM</th><th>fps</th><th>p95 ms</th><th>jank</th><th>long tasks</th><th>scale</th><th>buffer</th><th>GPU MB</th><th>heap MB</th><th>seen</th><th>country</th></tr></thead>
        <tbody>
          {rows.map((s) => {
            const [label, cls] = status(s);
            const sp = s.spec ?? {}, l = s.last ?? {};
            return (
              <tr key={s.session} title={s.ua ?? ""}>
                <td>{new Date(s.started).toISOString().slice(5, 16).replace("T", " ")}</td>
                <td className={cls}>{label}</td>
                <td>{shortUa(s.ua)}</td>
                <td>{sp.hints?.model || sp.hints?.platform || "–"}</td>
                <td className="gpu" title={sp.gpu}>{sp.gpu ?? (s.failed ? sp.error : "–")}</td>
                <td>{l.tier ?? sp.tier ?? "–"}</td>
                <td>{sp.viewport ? `${sp.viewport[0]}×${sp.viewport[1]} @${sp.dpr}` : "–"}</td>
                <td>{n(sp.cores)} / {sp.memoryGB ? `${sp.memoryGB} GB` : "–"}</td>
                <td>{n(s.fps)}</td>
                <td>{n(s.p95)}</td>
                <td>{n(s.jank)}</td>
                <td>{s.long_share == null ? "–" : `${Math.round(s.long_share * 100)} %`}</td>
                <td>{n(l.renderScale, 2)}</td>
                <td>{l.buffer ? `${l.buffer[0]}×${l.buffer[1]}` : "–"}</td>
                <td>{n(s.gpu_mb)}</td>
                <td>{n(s.heap_mb)}{l.heapLimitMB ? ` / ${l.heapLimitMB}` : ""}</td>
                <td>{n(s.dur_s)} s</td>
                <td>{s.country ?? "–"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
