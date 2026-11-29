import type { Metadata } from "next";
import { connection } from "next/server";
import { perfDb } from "../../../api/hero-perf/db";
import { LiveRefresh } from "../../LiveRefresh";
import { Chart, Chip, isSoftwareGpu, n, Page, shortUa, status } from "../../ui";

export const metadata: Metadata = { title: "Retrux · session", robots: { index: false, follow: false } };

type Row = { at: string; kind: string; t: number | null; ua: string | null; country: string | null; data: Record<string, any> };
type Finding = { sev: "bad" | "warn" | "ok" | "dim"; title: string; detail: string };

const COLOR = { bad: "#ff7a7a", warn: "#f0c36a", ok: "#7fd1a0", dim: "#5c6977" };
const nums = (v: unknown[]) => v.filter((x): x is number => typeof x === "number");
const med = (v: unknown[]) => {
  const a = nums(v).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : null;
};

/**
 * Heuristic diagnosis from a session's beats. Order of the checks = order of likelihood for this hero: a software renderer, then
 * where the frame time goes (GPU, main thread, engine CPU), then memory and the end of the session.
 */
function diagnose(spec: Record<string, any>, beats: Record<string, any>[], lastKind: string, live: boolean, durS: number): Finding[] {
  const out: Finding[] = [];
  const vis = beats.filter((b) => b.visible !== false && b.fps != null);
  const p95 = med(vis.map((b) => b.frameP95));
  const gpu = med(vis.map((b) => b.gpuP95));
  const cpu = med(vis.map((b) => b.cpuP95));
  const fps = med(vis.map((b) => b.fps));
  const longShare = med(vis.map((b) => b.longTaskShare));
  const loafMs = nums(vis.map((b) => b.loaf?.blockMs)).reduce((a, b) => a + b, 0);
  const stalls = beats.flatMap((b) => b.stalls ?? []) as [number, number][];

  if (isSoftwareGpu(spec.gpu))
    out.push({ sev: "dim", title: "Software renderer", detail: `“${spec.gpu}”: no GPU acceleration. Usually a bot / headless browser, or hardware acceleration switched off; everything renders on the CPU.` });
  if (lastKind === "fail") out.push({ sev: "bad", title: "WebGL 2 unavailable", detail: String(spec.error ?? "The engine could not start; the visitor saw the poster.") });

  if (p95 != null && p95 > 25) {
    const budget = `${n(p95, 1)} ms at p95 (${n(fps)} fps median; 16.7 ms = 60 fps)`;
    if (gpu != null && gpu > p95 * 0.6)
      out.push({ sev: "bad", title: "GPU-bound", detail: `${budget}. The GPU needs ${n(gpu, 1)} ms per frame (p95), so shaders / fill rate set the pace: lower the tier, the render scale or the pixel cap for this GPU.` });
    else if ((longShare ?? 0) > 0.1 || loafMs > durS * 100)
      out.push({ sev: "bad", title: "Main thread blocked", detail: `${budget}. Long tasks took ${Math.round((longShare ?? 0) * 100)} % of the time; see “Blocking scripts” below for what ran.` });
    else if (cpu != null && cpu > p95 * 0.5)
      out.push({ sev: "warn", title: "Engine CPU-heavy", detail: `${budget}. The engine’s own JS + GL submit takes ${n(cpu, 1)} ms per frame (p95): a slow CPU or a slow GL driver.` });
    else if (gpu == null)
      out.push({ sev: "warn", title: "Slow frames, cause not measurable here", detail: `${budget}. This browser has no GPU timer and the main thread was mostly free (CPU ${n(cpu, 1)} ms), which points at the GPU (fill rate) or the compositor.` });
    else out.push({ sev: "warn", title: "Slow frames outside the engine", detail: `${budget}, but GPU ${n(gpu, 1)} ms and CPU ${n(cpu, 1)} ms are small: frame pacing, the compositor or another tab / app competing for the GPU.` });
  } else if (p95 != null) out.push({ sev: "ok", title: "Frame rate fine", detail: `${n(p95, 1)} ms at p95, ${n(fps)} fps median.` });

  const minScale = Math.min(...nums(beats.map((b) => b.renderScale)));
  if (Number.isFinite(minScale) && minScale <= 0.62)
    out.push({ sev: "warn", title: "Adaptive resolution at its floor", detail: `The render scale went down to ${n(minScale, 2)}: the device could not hold the frame rate even at reduced resolution.` });

  if (stalls.length) {
    const held = vis.filter((b) => (b.holdMax ?? 0) > 0.3 && b.stalls?.length).length;
    out.push({ sev: stalls.some((s) => s[1] > 1000) ? "bad" : "warn", title: `${stalls.length} stall${stalls.length > 1 ? "s" : ""} (frames over 250 ms)`,
      detail: `Worst ${Math.max(...stalls.map((s) => s[1]))} ms.${held ? ` ${held} of the reports with stalls were during a press-and-hold.` : ""} Times are marked red on the frame chart.` });
  }

  const gpuMB = Math.max(0, ...nums(beats.map((b) => b.gpuPeakMB)));
  if (spec.memoryGB && gpuMB > spec.memoryGB * 1024 * 0.12)
    out.push({ sev: spec.memoryGB <= 4 ? "bad" : "warn", title: "GPU memory high for this device", detail: `${gpuMB} MB of GPU allocations on a device reporting ${spec.memoryGB} GB of RAM (shared with the GPU on laptops and phones): memory pressure can freeze or kill the tab.` });

  const heap = nums(beats.map((b) => b.heapMB));
  if (heap.length >= 4 && heap[heap.length - 1] - heap[0] > 40 && heap[heap.length - 1] >= Math.max(...heap) * 0.95)
    out.push({ sev: "warn", title: "JS heap keeps growing", detail: `${heap[0]} → ${heap[heap.length - 1]} MB over the session: a possible leak.` });

  if (lastKind === "lost") out.push({ sev: "bad", title: "WebGL context lost", detail: "The GPU process reset or reclaimed the context: usually GPU memory exhaustion or a driver crash. The values at that moment are the last report below." });
  else if (!live && lastKind !== "end" && lastKind !== "fail" && !isSoftwareGpu(spec.gpu)) {
    const l = beats[beats.length - 1] ?? {};
    out.push({ sev: "warn", title: "No goodbye", detail: `The page stopped reporting while visible (last report ${n(durS)} s in): it froze, crashed, was killed for memory or lost the network. Last state: ${n(l.fps)} fps, GPU mem ${n(l.gpuMB)} MB, heap ${n(l.heapMB)} MB, scale ${n(l.renderScale, 2)}.` });
  }
  if (spec.battery && spec.battery.charging === false && spec.battery.level < 0.2)
    out.push({ sev: "warn", title: "Low battery", detail: `${Math.round(spec.battery.level * 100)} % and not charging: the OS may throttle the CPU / GPU.` });
  return out;
}

export default async function SessionPage({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await params;
  const db = perfDb();
  if (!db) return <Page><p className="warn">No database linked.</p></Page>;
  await db.ready;
  const rows = (await db.sql`select at, kind, t, ua, country, data from hero_perf where session = ${id} order by at`) as Row[];
  if (!rows.length) return <Page><a href="/dash" className="muted">← dash</a><p>No session “{id}”.</p></Page>;

  const spec = rows.find((r) => r.kind === "start" || r.kind === "fail")?.data ?? {};
  const beats = rows.filter((r) => r.kind !== "start" && r.kind !== "fail");
  const B = beats.map((r) => r.data);
  const x = beats.map((r) => (r.t ?? 0) / 1000);
  const lastKind = rows[rows.length - 1].kind;
  const live = Date.now() - new Date(rows[rows.length - 1].at).getTime() < 90_000;
  // Watching a live session switches its beats to one per second; this page re-renders every 2 s, so the mark lapses ~15 s after
  // the page closes and the visitor drops back to every 10 s (api/hero-perf route + app/hero/telemetry.ts).
  if (live && lastKind !== "end" && lastKind !== "lost")
    await db.sql`insert into hero_watch (session, until) values (${id}, now() + interval '15 seconds')
      on conflict (session) do update set until = excluded.until`;
  const perSecond = beats.length > 1 && (beats[beats.length - 1].t ?? 0) - (beats[beats.length - 2].t ?? 0) < 2000;
  const durS = Math.max(0, ...x);
  const [label, cls] = status({ last_kind: lastKind, live, gpu: spec.gpu });
  const findings = diagnose(spec, B, lastKind, live, durS);
  const stalls = B.flatMap((b) => b.stalls ?? []) as [number, number][];
  const scripts = new Map<string, number>();
  for (const b of B) for (const [k, ms] of (b.loaf?.top ?? []) as [string, number][]) scripts.set(k, (scripts.get(k) ?? 0) + ms);
  const ua = rows[0].ua;

  return (
    <Page>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <a href="/dash" className="muted">← all sessions</a>
        {live && (
          <span className="row">
            <span className={perSecond ? "live" : "muted"}>{perSecond ? "streaming 1/s" : "switching to 1/s (≤ 10 s)…"}</span>
            <LiveRefresh />
          </span>
        )}
      </div>
      <h1 style={{ marginTop: 10 }}>{shortUa(ua)}{spec.hints?.model ? ` · ${spec.hints.model}` : ""} <span className={cls} style={{ fontSize: 14 }}>{label}</span></h1>
      <div className="muted break">{spec.gpu ?? "(no device report)"}</div>
      <div className="row" style={{ marginTop: 8 }}>
        <Chip k="started" v={`${new Date(rows[0].at).toISOString().replace("T", " ").slice(0, 19)} UTC`} />
        <Chip k="seen" v={`${n(durS)} s`} />
        <Chip k="tier" v={B[B.length - 1]?.tier ?? spec.tier ?? "–"} />
        <Chip k="screen" v={spec.viewport ? `${spec.viewport[0]}×${spec.viewport[1]} @${n(spec.dpr, 2)}` : "–"} />
        <Chip k="cores" v={n(spec.cores)} />
        <Chip k="RAM" v={spec.memoryGB ? `${spec.memoryGB} GB` : "–"} />
        <Chip k="touch" v={n(spec.touch)} />
        <Chip k="net" v={spec.net ?? "–"} />
        <Chip k="battery" v={spec.battery ? `${Math.round(spec.battery.level * 100)} %${spec.battery.charging ? " ⚡" : ""}` : "–"} />
        <Chip k="GPU timer" v={spec.gpuTimer ? "yes" : "no"} />
        <Chip k="country" v={rows[0].country ?? "–"} />
      </div>

      <h2>Diagnosis</h2>
      <div className="list">
        {findings.length === 0 && <div className="muted">Not enough reports yet.</div>}
        {findings.map((f) => (
          <div key={f.title} className="finding" style={{ borderColor: COLOR[f.sev] }}>
            <div style={{ color: COLOR[f.sev] }}>{f.title}</div>
            <div className="break">{f.detail}</div>
          </div>
        ))}
      </div>

      <h2>Timeline</h2>
      {beats.length < 2 ? (
        <p className="muted">Fewer than two reports: nothing to chart yet{live ? " (reports arrive every 10 s, every second while this page is open)" : ""}.</p>
      ) : (
        <>
          <Chart title="Frame time" unit=" ms" cap={100} x={x} marks={stalls.map((s) => s[0])} refs={[{ y: 16.7, label: "60 fps" }, { y: 33.3, label: "30 fps" }]}
            series={[{ label: "p50", color: "#7fd1a0", values: B.map((b) => b.frameP50) }, { label: "p95", color: "#f0c36a", values: B.map((b) => b.frameP95) },
              { label: "max", color: "#ff7a7a", values: B.map((b) => b.frameMax), dash: true }]} />
          <Chart title="Where the frame goes (p95)" unit=" ms" x={x} refs={[{ y: 16.7, label: "60 fps budget" }]}
            series={[{ label: "GPU", color: "#ff9f7a", values: B.map((b) => b.gpuP95) }, { label: "engine CPU", color: "#9fd3ff", values: B.map((b) => b.cpuP95) },
              { label: "frame", color: "#f0c36a", values: B.map((b) => b.frameP95), dash: true }]} />
          <Chart title="Frame rate" x={x} series={[{ label: "fps", color: "#7fd1a0", values: B.map((b) => b.fps) }]} refs={[{ y: 60, label: "60" }]} />
          <Chart title="Main thread" unit=" ms" x={x}
            series={[{ label: "blocking (LoAF)", color: "#ff7a7a", values: B.map((b) => b.loaf?.blockMs) },
              { label: "long tasks / s", color: "#c39bff", values: B.map((b, i) => (b.longTaskShare == null ? null : b.longTaskShare * 1000)) }]} />
          <Chart title="Memory" unit=" MB" x={x}
            series={[{ label: "GPU alloc", color: "#7ab8ff", values: B.map((b) => b.gpuMB) }, { label: "JS heap", color: "#c39bff", values: B.map((b) => b.heapMB) }]} />
          <Chart title="Render scale · hold" height={90} x={x}
            series={[{ label: "scale", color: "#9fd3ff", values: B.map((b) => b.renderScale) }, { label: "hold", color: "#f0c36a", values: B.map((b) => b.holdMax), dash: true }]} />
        </>
      )}

      {scripts.size > 0 && (
        <>
          <h2>Blocking scripts (long animation frames)</h2>
          <div className="list">
            {[...scripts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, ms]) => (
              <div key={k} className="row card"><b style={{ color: "#fff", fontWeight: 500, minWidth: 70 }}>{ms} ms</b><span className="break">{k}</span></div>
            ))}
          </div>
        </>
      )}

      {stalls.length > 0 && (
        <>
          <h2>Stalls</h2>
          <div className="row">{stalls.map(([t, ms], i) => <Chip key={i} k={`${n(t, 1)} s`} v={`${ms} ms`} cls={ms > 1000 ? "bad" : "warn"} />)}</div>
        </>
      )}

      <h2>Reports</h2>
      <div className="list">
        {rows.slice().reverse().slice(0, 60).map((r, i) => (
          <div key={i} className="row">
            <span className="muted">{n((r.t ?? 0) / 1000, 1)} s</span>
            <span className={r.kind === "lost" || r.kind === "fail" ? "bad" : r.kind === "end" ? "ok" : ""}>{r.kind}</span>
            {r.kind !== "start" && <>
              <Chip k="fps" v={n(r.data.fps)} />
              <Chip k="p95" v={n(r.data.frameP95, 1)} />
              <Chip k="GPU" v={n(r.data.gpuP95, 1)} />
              <Chip k="mem" v={`${n(r.data.gpuMB)}/${n(r.data.heapMB)} MB`} />
              {r.data.visible === false && <span className="dim">hidden</span>}
            </>}
          </div>
        ))}
      </div>

      <h2>Raw</h2>
      <details className="card">
        <summary className="muted" style={{ cursor: "pointer" }}>device report + user agent</summary>
        <pre style={{ marginTop: 8 }}>{JSON.stringify({ ua, ...spec }, null, 2)}</pre>
      </details>
    </Page>
  );
}
