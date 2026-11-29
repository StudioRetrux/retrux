import type { ReactNode } from "react";

/** Shared look for /dash pages: everything wraps (cards and chips, no wide tables); only charts may scroll sideways. */
export const CSS = `
  .dash { position: fixed; inset: 0; overflow-y: auto; overflow-x: hidden; user-select: text; -webkit-user-select: text; background: #0e1217;
    color: #d8dee6; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .dash .wrap { max-width: 1400px; margin: 0 auto; padding: clamp(14px, 3vw, 28px); }
  .dash a { color: inherit; text-decoration: none; }
  .dash h1 { font-size: 18px; font-weight: 500; margin: 0; color: #fff; }
  .dash h2 { font-size: 14px; color: #fff; font-weight: 500; margin: 28px 0 8px; }
  .dash .muted { color: #7d8b9b; }
  .dash .ok { color: #7fd1a0 } .dash .warn { color: #f0c36a } .dash .bad { color: #ff7a7a } .dash .live { color: #7ab8ff } .dash .dim { color: #5c6977 }
  .dash .row { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: baseline; }
  .dash .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; margin: 14px 0; }
  .dash .tile { background: #151b23; border-radius: 8px; padding: 12px 14px; min-width: 0; }
  .dash .tile b { display: block; font-size: 22px; color: #fff; font-weight: 500; }
  .dash .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); gap: 10px; }
  .dash .card { background: #151b23; border-radius: 8px; padding: 12px 14px; min-width: 0; display: block; }
  .dash a.card:hover { background: #1b232d; }
  .dash .list { display: flex; flex-direction: column; gap: 6px; }
  .dash .ell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .dash .chip { white-space: nowrap; }
  .dash .chip i { font-style: normal; color: #7d8b9b; margin-right: 4px; }
  .dash .break { overflow-wrap: anywhere; }
  .dash pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
  .dash .chart { background: #151b23; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
  .dash .chart .scroll { overflow-x: auto; }
  .dash .finding { border-left: 3px solid; padding: 6px 10px; background: #151b23; border-radius: 0 6px 6px 0; }
`;

export function Page({ children }: { children: ReactNode }) {
  return (
    <div className="dash">
      <style>{CSS}</style>
      <div className="wrap">{children}</div>
    </div>
  );
}

export const Chip = ({ k, v, cls }: { k: string; v: ReactNode; cls?: string }) => (
  <span className={`chip ${cls ?? ""}`}>
    <i>{k}</i>
    {v}
  </span>
);

/** "Chrome 142 · Windows", "Safari 18 · iPhone" from the user agent: enough to tell devices apart. */
export function shortUa(ua: string | null | undefined) {
  if (!ua) return "?";
  const m = (re: RegExp) => re.exec(ua)?.[1];
  const browser = m(/Edg\/(\d+)/) ? `Edge ${m(/Edg\/(\d+)/)}` : m(/Firefox\/(\d+)/) ? `Firefox ${m(/Firefox\/(\d+)/)}`
    : m(/Chrome\/(\d+)/) ? `Chrome ${m(/Chrome\/(\d+)/)}` : m(/Version\/([\d.]+).*Safari/) ? `Safari ${m(/Version\/([\d.]+)/)}` : "other";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS"
    : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "?";
  return `${browser} · ${os}`;
}

export const isSoftwareGpu = (gpu: unknown) => typeof gpu === "string" && /swiftshader|llvmpipe|software|basic render/i.test(gpu);

/** Session status from its last beacon. "No end" = it stopped reporting while visible: froze, crashed, killed or went offline. */
export function status(s: { last_kind: string; live: boolean; gpu?: unknown }): [string, string] {
  if (isSoftwareGpu(s.gpu)) return ["software GPU (bot?)", "dim"];
  if (s.last_kind === "fail") return ["no WebGL 2", "bad"];
  if (s.last_kind === "lost") return ["context lost", "bad"];
  if (s.live) return ["live", "live"];
  if (s.last_kind === "end") return ["ok", "ok"];
  return ["no end (froze/killed?)", "warn"];
}

export const n = (v: unknown, d = 0) => (v == null || v === "" || Number.isNaN(Number(v)) ? "–" : Number(v).toFixed(d));

type Series = { label: string; color: string; values: (number | null | undefined)[]; dash?: boolean };

/**
 * Line chart over session time. Lines stay 1.5 px at any width (non-scaling stroke); labels are HTML, so the SVG can stretch.
 * Long sessions (one sample per second) get 3 px per sample and scroll sideways inside the chart only.
 */
export function Chart({ title, x, series, unit = "", refs = [], marks = [], height = 140, cap }: {
  title: string; x: number[]; series: Series[]; unit?: string; refs?: { y: number; label: string }[]; marks?: number[]; height?: number;
  /** Clip the y axis here (values above draw at the top edge), so one outlier does not flatten the rest. */
  cap?: number;
}) {
  const all = series.flatMap((s) => s.values).filter((v): v is number => typeof v === "number");
  const top = Math.max(1, ...all, ...refs.map((r) => r.y));
  const hi = Math.min(top, cap ?? Infinity) * 1.08;
  const x0 = x[0] ?? 0, x1 = Math.max(x0 + 1, x[x.length - 1] ?? 1);
  const W = 1000;
  const px = (t: number) => ((t - x0) / (x1 - x0)) * W;
  const py = (v: number) => Math.max(1, height - (v / hi) * height);
  const path = (vals: Series["values"]) => {
    let d = "", pen = false;
    vals.forEach((v, i) => {
      if (typeof v !== "number") return void (pen = false);
      d += `${pen ? "L" : "M"}${px(x[i]).toFixed(1)},${py(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const last = (vals: Series["values"]) => [...vals].reverse().find((v) => typeof v === "number");
  return (
    <div className="chart">
      <div className="row" style={{ marginBottom: 6 }}>
        <span style={{ color: "#fff" }}>{title}</span>
        {series.map((s) => (
          <span key={s.label} className="chip">
            <span style={{ color: s.color }}>━</span> {s.label} <b style={{ color: "#fff", fontWeight: 500 }}>{n(last(s.values), 1)}{unit}</b>
          </span>
        ))}
        <span className="muted" style={{ marginLeft: "auto" }}>axis {n(hi / 1.08, 0)}{unit}{cap != null && top > cap ? ` (clipped, peak ${n(top)}${unit})` : ""}</span>
      </div>
      <div className="scroll">
        <div style={{ minWidth: `max(100%, ${x.length * 3}px)`, position: "relative" }}>
          <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" style={{ width: "100%", height, display: "block" }}>
            {refs.map((r) => (
              <line key={r.label} x1={0} x2={W} y1={py(r.y)} y2={py(r.y)} stroke="#2a3542" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
            ))}
            {marks.map((t, i) => (
              <line key={i} x1={px(t)} x2={px(t)} y1={0} y2={height} stroke="#ff7a7a" strokeOpacity={0.6} vectorEffect="non-scaling-stroke" />
            ))}
            {series.map((s) => (
              <path key={s.label} d={path(s.values)} fill="none" stroke={s.color} strokeWidth={1.5} strokeDasharray={s.dash ? "5 4" : undefined} vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
          {refs.map((r) => (
            <span key={r.label} className="dim" style={{ position: "absolute", right: 4, top: py(r.y) < 16 ? py(r.y) + 2 : py(r.y) - 16, fontSize: 11 }}>{r.label}</span>
          ))}
          <div className="row muted" style={{ justifyContent: "space-between", fontSize: 11 }}>
            <span>{n(x0)} s</span>
            <span>{n(x1)} s</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Sparkline that fills its card's width. */
export function Spark({ values, color }: { values: (number | null | undefined)[]; color: string }) {
  const v = values.filter((x): x is number => typeof x === "number");
  const W = 200, H = 32;
  const hi = Math.max(1, ...v);
  const pts = v.map((x, i) => `${(i / Math.max(1, v.length - 1)) * W},${H - (x / hi) * (H - 3) - 1.5}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ width: "100%", height: H, display: "block", background: "#0e1217", borderRadius: 4 }}>
      {v.length > 1 && <polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}
