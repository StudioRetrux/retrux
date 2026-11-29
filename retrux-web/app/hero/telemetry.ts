import type { HeroEngine } from "./engine/HeroEngine";

/**
 * Field performance reports for the hero, POSTed to /api/hero-perf (Neon, table hero_perf).
 *
 * One row per beacon: "start" (device spec), "beat" at 10 s, 30 s then every 60 s, "end" when the tab is hidden, "lost" on a
 * WebGL context loss, "fail" when the engine could not start. A device that freezes or gets killed sends no "end": its last
 * "beat" is the last known state. Browsers expose no CPU or GPU utilisation, so the reports carry proxies: main-thread
 * long-task share (CPU), frame-time percentiles + the adaptive render scale (GPU load), the engine's GPU memory tally and
 * Chrome's JS heap (RAM).
 */
const URL_ = "/api/hero-perf";
const session = Math.random().toString(36).slice(2, 12);

type Nav = Navigator & {
  deviceMemory?: number;
  connection?: { effectiveType?: string; saveData?: boolean };
  userAgentData?: { getHighEntropyValues(h: string[]): Promise<Record<string, unknown>> };
};

function send(kind: string, data: Record<string, unknown>) {
  const body = JSON.stringify({ session, kind, t: Math.round(performance.now()), data });
  // sendBeacon survives the tab closing; fetch keepalive is the fallback.
  if (!navigator.sendBeacon?.(URL_, new Blob([body], { type: "application/json" })))
    void fetch(URL_, { method: "POST", body, keepalive: true, headers: { "content-type": "application/json" } }).catch(() => {});
}

async function deviceSpec() {
  const n = navigator as Nav;
  const hints = await n.userAgentData?.getHighEntropyValues(["model", "platform", "platformVersion", "architecture"]).catch(() => undefined);
  return {
    cores: n.hardwareConcurrency,
    memoryGB: n.deviceMemory, // Chrome only, capped at 8
    screen: [screen.width, screen.height],
    viewport: [innerWidth, innerHeight],
    dpr: devicePixelRatio,
    touch: n.maxTouchPoints,
    net: n.connection?.effectiveType,
    hints,
  };
}

export function reportHeroFailure(err: unknown) {
  void deviceSpec().then((spec) => send("fail", { ...spec, error: String(err).slice(0, 300) }));
}

export function startHeroTelemetry(engine: HeroEngine, canvas: HTMLCanvasElement): () => void {
  const frames: number[] = [];
  let longMs = 0;
  let prev = performance.now();
  let raf = 0;
  let sinceBeat = prev;
  const tick = (now: number) => {
    frames.push(now - prev);
    prev = now;
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);

  let obs: PerformanceObserver | undefined;
  try {
    obs = new PerformanceObserver((l) => l.getEntries().forEach((e) => (longMs += e.duration)));
    obs.observe({ type: "longtask", buffered: false }); // Chromium only
  } catch {
    obs = undefined;
  }

  const perf = () => {
    const now = performance.now();
    const f = frames.splice(0).sort((a, b) => a - b);
    const q = (p: number) => (f.length ? Math.round(f[Math.min(f.length - 1, Math.floor(p * f.length))] * 10) / 10 : null);
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    const MB = (b?: number) => (b == null ? null : Math.round(b / 1048576));
    const out = {
      fps: f.length ? Math.round((f.length * 1000) / (now - sinceBeat)) : null,
      frameP50: q(0.5),
      frameP95: q(0.95),
      frameMax: q(1),
      jank: f.filter((x) => x > 50).length, // frames over 50 ms since the last beat
      longTaskShare: obs ? Math.round((longMs / (now - sinceBeat)) * 100) / 100 : null,
      tier: engine.state.tier,
      renderScale: engine.state.renderScale,
      buffer: [canvas.width, canvas.height],
      gpuMB: MB(engine.gpuMemory?.bytes),
      gpuPeakMB: MB(engine.gpuMemory?.peak),
      heapMB: MB(heap?.usedJSHeapSize),
      heapLimitMB: MB(heap?.jsHeapSizeLimit),
    };
    longMs = 0;
    sinceBeat = now;
    return out;
  };

  void deviceSpec().then((spec) => send("start", { ...spec, gpu: engine.gpu, tier: engine.state.tier }));
  const timers: number[] = [];
  const beat = () => send("beat", perf());
  timers.push(window.setTimeout(beat, 10_000), window.setTimeout(beat, 30_000));
  timers.push(window.setTimeout(() => timers.push(window.setInterval(beat, 60_000)), 30_000));

  const onHide = () => document.visibilityState === "hidden" && send("end", perf());
  const onLost = () => send("lost", perf());
  document.addEventListener("visibilitychange", onHide);
  canvas.addEventListener("webglcontextlost", onLost);

  return () => {
    cancelAnimationFrame(raf);
    timers.forEach((t) => (clearTimeout(t), clearInterval(t)));
    obs?.disconnect();
    document.removeEventListener("visibilitychange", onHide);
    canvas.removeEventListener("webglcontextlost", onLost);
  };
}
