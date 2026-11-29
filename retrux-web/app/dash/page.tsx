import type { Metadata } from "next";
import { connection } from "next/server";
import { perfDb } from "../api/hero-perf/db";
import { LiveRefresh } from "./LiveRefresh";
import { Chip, isSoftwareGpu, n, Page, shortUa, Spark, status } from "./ui";

export const metadata: Metadata = { title: "Retrux · hero perf", robots: { index: false, follow: false } };

const DAYS = 7;

type Session = {
  session: string; started: string; dur_s: number | null; last_kind: string; live: boolean; country: string | null; ua: string | null;
  spec: Record<string, any> | null; last: Record<string, any> | null;
  fps: number | null; p95: number | null; gpu_ms: number | null; cpu_ms: number | null; gpu_mb: number | null; heap_mb: number | null;
  jank: number | null; stalls: number | null; long_share: number | null;
};
type Live = { session: string; ua: string | null; spec: Record<string, any> | null; beats: Record<string, any>[]; age_s: number };

/** One row per session over the window: spec from its first beacon, medians / worst cases from its beats. */
async function load() {
  const db = perfDb();
  if (!db) return null;
  await db.ready;
  return (await db.sql`
    select session, min(at) started, round(max(t) / 1000.0) dur_s, (array_agg(kind order by at desc))[1] last_kind,
      max(at) > now() - interval '90 seconds' live, max(country) country, max(ua) ua,
      (array_agg(data order by at) filter (where kind in ('start', 'fail')))[1] spec,
      (array_agg(data order by at desc) filter (where kind in ('beat', 'end', 'lost')))[1] last,
      percentile_cont(0.5) within group (order by (data->>'fps')::float) filter (where data ? 'fps' and (data->>'visible')::boolean is not false) fps,
      max((data->>'frameP95')::float) p95,
      percentile_cont(0.5) within group (order by (data->>'gpuP95')::float) filter (where data ? 'gpuP95') gpu_ms,
      percentile_cont(0.5) within group (order by (data->>'cpuP95')::float) filter (where data ? 'cpuP95') cpu_ms,
      max((data->>'gpuPeakMB')::int) gpu_mb, max((data->>'heapMB')::int) heap_mb,
      sum((data->>'jank')::int) jank, sum(jsonb_array_length(coalesce(data->'stalls', '[]'))) stalls,
      max((data->>'longTaskShare')::float) long_share
    from hero_perf where at > now() - make_interval(days => ${DAYS})
    group by session order by started desc limit 500`) as Session[];
}

/** Sessions that reported in the last 15 s, with their last 2 minutes of beats (live testers send one every 2 s). */
async function loadLive() {
  const db = perfDb();
  if (!db) return [];
  await db.ready;
  return (await db.sql`
    with live as (select session from hero_perf group by session having max(at) > now() - interval '15 seconds')
    select h.session, max(h.ua) ua,
      (select data from hero_perf s where s.session = h.session and s.kind = 'start' order by at limit 1) spec,
      coalesce(json_agg(h.data order by h.at) filter (where h.kind <> 'start' and h.at > now() - interval '2 minutes'), '[]') beats,
      extract(epoch from now() - max(h.at))::int age_s
    from hero_perf h join live using (session) group by h.session order by min(h.at) desc`) as Live[];
}

export default async function Dash() {
  await connection();
  const [rows, live] = await Promise.all([load().catch((e: unknown) => String(e)), loadLive().catch(() => [] as Live[])]);
  return (
    <Page>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Hero field performance</h1>
        <LiveRefresh />
      </div>
      <p className="muted" style={{ margin: "6px 0 0" }}>
        Last {DAYS} days. Browsers expose no CPU / GPU utilisation: CPU ms is the engine’s own JS + GL submit time per frame, GPU ms its
        measured GPU time (Chrome desktop only), long tasks the share of time the main thread was blocked, GPU MB the engine’s allocation
        tally (a lower bound). Click a session for its timeline and diagnosis.
      </p>

      <h2>Live now</h2>
      <p className="muted" style={{ margin: "0 0 10px" }}>Browsers that logged in to /dash once (this one included) stream every 2 s; other visitors report every 60 s.</p>
      <div className="cards">
        {live.length === 0 && <div className="muted">Nobody on the hero right now.</div>}
        {live.map((s) => <LiveCard key={s.session} s={s} />)}
      </div>

      {rows === null ? (
        <p className="warn">No database linked (DATABASE_URL is unset). Beacons are being dropped.</p>
      ) : typeof rows === "string" ? (
        <p className="bad break">Database error: {rows}</p>
      ) : (
        <Body rows={rows} />
      )}
    </Page>
  );
}

function LiveCard({ s }: { s: Live }) {
  const sp = s.spec ?? {}, l = s.beats[s.beats.length - 1] ?? {};
  const metrics: [string, string, string, string][] = [
    ["fps", "fps", "#7fd1a0", ""], ["frameP95", "frame p95", "#f0c36a", " ms"], ["gpuP95", "GPU p95", "#ff9f7a", " ms"],
    ["cpuP95", "CPU p95", "#9fd3ff", " ms"], ["gpuMB", "GPU mem", "#7ab8ff", " MB"], ["heapMB", "JS heap", "#c39bff", " MB"],
  ];
  return (
    <a className="card" href={`/dash/s/${s.session}`}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span style={{ color: "#fff" }}>{shortUa(s.ua)}{sp.hints?.model ? ` · ${sp.hints.model}` : ""}</span>
        <span className="live">{s.age_s}s ago</span>
      </div>
      <div className="muted ell" title={sp.gpu}>{sp.gpu ?? "?"}</div>
      <div className="muted" style={{ marginBottom: 8 }}>{l.tier ?? sp.tier ?? "–"} · {sp.viewport ? `${sp.viewport[0]}×${sp.viewport[1]} @${n(sp.dpr, 2)}` : "–"}</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px 12px" }}>
        {metrics.map(([k, label, color, unit]) => (
          <div key={k} style={{ minWidth: 0 }}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span className="muted">{label}</span>
              <span style={{ color: "#fff" }}>{l[k] == null ? "–" : `${l[k]}${unit}`}</span>
            </div>
            <Spark values={s.beats.map((b) => b[k])} color={color} />
          </div>
        ))}
      </div>
    </a>
  );
}

function Body({ rows }: { rows: Session[] }) {
  const real = rows.filter((s) => !isSoftwareGpu(s.spec?.gpu));
  const count = (f: (s: Session) => boolean) => real.filter(f).length;
  const groups = new Map<string, Session[]>();
  for (const s of rows) {
    const k = `${s.spec?.gpu ?? "(unknown)"}|${s.last?.tier ?? s.spec?.tier ?? "–"}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  const median = (v: (number | null)[]) => {
    const a = v.filter((x): x is number => x != null).sort((x, y) => x - y);
    return a.length ? a[Math.floor(a.length / 2)] : null;
  };
  const max = (v: (number | null)[]) => {
    const a = v.filter((x): x is number => x != null);
    return a.length ? Math.max(...a) : null;
  };
  const noEnd = (s: Session) => status({ ...s, gpu: s.spec?.gpu })[0].startsWith("no end");

  return (
    <>
      <div className="tiles">
        <div className="tile"><b>{real.length}</b>sessions</div>
        <div className="tile"><b className="warn">{count(noEnd)}</b>no end (froze / killed?)</div>
        <div className="tile"><b className="bad">{count((s) => s.last_kind === "lost")}</b>context lost</div>
        <div className="tile"><b className="bad">{count((s) => s.last_kind === "fail")}</b>no WebGL 2</div>
        <div className="tile"><b>{n(median(real.map((s) => s.fps)))}</b>median fps</div>
        <div className="tile"><b className="dim">{rows.length - real.length}</b>software GPU (bots)</div>
      </div>

      <h2>By GPU</h2>
      <div className="cards">
        {[...groups].sort((a, b) => b[1].length - a[1].length).map(([k, ss]) => {
          const [gpu, tier] = k.split("|");
          return (
            <div key={k} className={`card ${isSoftwareGpu(gpu) ? "dim" : ""}`}>
              <div className="break" style={{ color: isSoftwareGpu(gpu) ? undefined : "#fff", marginBottom: 6 }}>{gpu}</div>
              <div className="row">
                <Chip k="tier" v={tier} />
                <Chip k="sessions" v={ss.length} />
                <Chip k="fps" v={n(median(ss.map((s) => s.fps)))} />
                <Chip k="worst p95" v={`${n(max(ss.map((s) => s.p95)))} ms`} />
                <Chip k="GPU" v={`${n(median(ss.map((s) => s.gpu_ms)), 1)} ms`} />
                <Chip k="GPU mem" v={`${n(max(ss.map((s) => s.gpu_mb)))} MB`} />
                <Chip k="heap" v={`${n(max(ss.map((s) => s.heap_mb)))} MB`} />
                <Chip k="no end" v={ss.filter(noEnd).length} cls={ss.some(noEnd) && !isSoftwareGpu(gpu) ? "warn" : ""} />
                <Chip k="lost" v={ss.filter((s) => s.last_kind === "lost").length} cls={ss.some((s) => s.last_kind === "lost") ? "bad" : ""} />
              </div>
            </div>
          );
        })}
      </div>

      <h2>Sessions</h2>
      <div className="list">
        {rows.map((s) => {
          const [label, cls] = status({ ...s, gpu: s.spec?.gpu });
          const sp = s.spec ?? {}, l = s.last ?? {};
          return (
            <a key={s.session} className={`card ${cls === "dim" ? "dim" : ""}`} href={`/dash/s/${s.session}`} title={s.ua ?? ""}>
              <div className="row">
                <span>{new Date(s.started).toISOString().slice(5, 16).replace("T", " ")} UTC</span>
                <span className={cls}>{label}</span>
                <span style={{ color: cls === "dim" ? undefined : "#fff" }}>{shortUa(s.ua)}{sp.hints?.model ? ` · ${sp.hints.model}` : ""}</span>
                <span className="muted">{s.country ?? ""}</span>
              </div>
              <div className="muted ell" title={sp.gpu}>{sp.gpu ?? "(no device report)"} · {l.tier ?? sp.tier ?? "–"} · {sp.viewport ? `${sp.viewport[0]}×${sp.viewport[1]} @${n(sp.dpr, 2)}` : "–"} · {n(sp.cores)} cores{sp.memoryGB ? ` · ${sp.memoryGB} GB` : ""}</div>
              <div className="row" style={{ marginTop: 4 }}>
                <Chip k="fps" v={n(s.fps)} />
                <Chip k="p95" v={`${n(s.p95)} ms`} />
                <Chip k="GPU" v={`${n(s.gpu_ms, 1)} ms`} />
                <Chip k="CPU" v={`${n(s.cpu_ms, 1)} ms`} />
                <Chip k="jank" v={n(s.jank)} />
                <Chip k="stalls" v={n(s.stalls)} cls={Number(s.stalls) > 0 ? "warn" : ""} />
                <Chip k="long tasks" v={s.long_share == null ? "–" : `${Math.round(s.long_share * 100)} %`} />
                <Chip k="GPU mem" v={`${n(s.gpu_mb)} MB`} />
                <Chip k="heap" v={`${n(s.heap_mb)} MB`} />
                <Chip k="seen" v={`${n(s.dur_s)} s`} />
              </div>
            </a>
          );
        })}
      </div>
    </>
  );
}
