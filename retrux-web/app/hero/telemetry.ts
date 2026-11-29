import type { HeroEngine } from "./engine/HeroEngine";

/**
 * Field performance reports for the hero, POSTed to /api/hero-perf (Neon, table hero_perf).
 *
 * One row per beacon: "start" (device spec), "beat" at 10 s, 30 s then every 60 s, "end" when the tab is hidden, "lost" on a
 * WebGL context loss, "fail" when the engine could not start. A device that freezes or gets killed sends no "end": its last
 * "beat" is the last known state. Browsers expose no CPU or GPU utilisation, so the reports carry proxies: main-thread
 * long-task share (CPU), frame-time percentiles + the adaptive render scale (GPU load), the engine's GPU memory tally and
 * Chrome's JS heap (RAM). Live testers (logged in to /dash once on this browser: cookie hero_live) beat every 2 s instead, for the
 * dash's "Live now" panel.
 */
const URL_ = "/api/hero-perf";
/** Only the production site reports (the route drops the rest too): no localhost, lab or preview sessions in the data. */
const LOG_HOSTS = ["retrux.com", "www.retrux.com"];
const enabled = () => typeof location !== "undefined" && LOG_HOSTS.includes(location.hostname);
const session = Math.random().toString(36).slice(2, 12);

type Nav = Navigator & {
  deviceMemory?: number;
  connection?: { effectiveType?: string; saveData?: boolean };
  userAgentData?: { getHighEntropyValues(h: string[]): Promise<Record<string, unknown>> };
};

function send(kind: string, data: Record<string, unknown>) {
  if (!enabled()) return;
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
    dpr: Math.round(devicePixelRatio * 100) / 100,
    touch: n.maxTouchPoints,
    net: n.connection?.effectiveType,
    hints,
  };
}

export function reportHeroFailure(err: unknown) {
  void deviceSpec().then((spec) => send("fail", { ...spec, error: String(err).slice(0, 300) }));
}

export function startHeroTelemetry(engine: HeroEngine, canvas: HTMLCanvasElement): () => void {
  if (!enabled()) return () => {};
  const frames: number[] = [];
  let longMs = 0;
  let prev = performance.now();
  let raf = 0;
  let sinceBeat = prev;
  const stalls: [number, number][] = []; // [seconds since load, ms] of frames over 250 ms (freeze candidates)
  let holdMax = 0;
  const tick = (now: number) => {
    const dt = now - prev;
    frames.push(dt);
    if (dt > 250 && document.visibilityState === "visible" && stalls.length < 10) stalls.push([Math.round(prev / 100) / 10, Math.round(dt)]);
    holdMax = Math.max(holdMax, engine.state.hold);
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
  // Long Animation Frames (Chrome 123+): which script held a frame up, so a main-thread jank names its cause.
  type LoAF = PerformanceEntry & { blockingDuration: number; scripts: { sourceURL: string; sourceFunctionName: string; invoker: string; duration: number }[] };
  let loafCount = 0, loafBlock = 0;
  const loafScripts = new Map<string, number>();
  let loafObs: PerformanceObserver | undefined;
  try {
    loafObs = new PerformanceObserver((l) =>
      (l.getEntries() as LoAF[]).forEach((e) => {
        loafCount++;
        loafBlock += e.blockingDuration;
        for (const sc of e.scripts ?? []) {
          const file = (sc.sourceURL || "").split("/").pop()?.split("?")[0] || "?";
          const k = `${sc.invoker || "?"} · ${sc.sourceFunctionName || "anon"} (${file})`.slice(0, 140);
          loafScripts.set(k, (loafScripts.get(k) ?? 0) + sc.duration);
        }
      }),
    );
    loafObs.observe({ type: "long-animation-frame", buffered: false });
  } catch {
    loafObs = undefined;
  }

  const perf = () => {
    const now = performance.now();
    const f = frames.splice(0).sort((a, b) => a - b);
    const q = (p: number) => (f.length ? Math.round(f[Math.min(f.length - 1, Math.floor(p * f.length))] * 10) / 10 : null);
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    const MB = (b?: number) => (b == null ? null : Math.round(b / 1048576));
    const pct = (a: number[], p: number) => {
      if (!a.length) return null;
      const s = a.splice(0).sort((x, y) => x - y);
      return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 10) / 10;
    };
    const cpu = engine.frameLog.cpu.slice(), gpu = engine.frameLog.gpu.slice();
    engine.frameLog.cpu.length = engine.frameLog.gpu.length = 0;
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
      cpuP50: pct(cpu.slice(), 0.5), // the engine's JS + GL submit time per frame
      cpuP95: pct(cpu, 0.95),
      gpuP50: pct(gpu.slice(), 0.5), // GPU time per frame (timer query; null where unsupported)
      gpuP95: pct(gpu, 0.95),
      loaf: loafObs ? { n: loafCount, blockMs: Math.round(loafBlock), top: [...loafScripts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, ms]) => [k, Math.round(ms)]) } : null,
      stalls: stalls.splice(0),
      holdMax: Math.round(holdMax * 100) / 100,
      visible: document.visibilityState === "visible",
      viewport: [innerWidth, innerHeight, Math.round(devicePixelRatio * 100) / 100],
    };
    longMs = loafCount = loafBlock = holdMax = 0;
    loafScripts.clear();
    sinceBeat = now;
    return out;
  };

  type Battery = { level: number; charging: boolean };
  const battery = (navigator as Navigator & { getBattery?: () => Promise<Battery> }).getBattery?.().catch(() => undefined);
  void Promise.all([deviceSpec(), battery]).then(([spec, b]) =>
    send("start", { ...spec, gpu: engine.gpu, tier: engine.state.tier, gpuTimer: engine.gpuTimed, battery: b ? { level: b.level, charging: b.charging } : null }),
  );
  const timers: number[] = [];
  const beat = () => send("beat", perf());
  if (/(^|; )hero_live=1/.test(document.cookie)) timers.push(window.setInterval(beat, 2_000));
  else {
    timers.push(window.setTimeout(beat, 10_000), window.setTimeout(beat, 30_000));
    timers.push(window.setTimeout(() => timers.push(window.setInterval(beat, 60_000)), 30_000));
  }

  const onHide = () => document.visibilityState === "hidden" && send("end", perf());
  const onLost = () => send("lost", perf());
  document.addEventListener("visibilitychange", onHide);
  canvas.addEventListener("webglcontextlost", onLost);

  return () => {
    cancelAnimationFrame(raf);
    timers.forEach((t) => (clearTimeout(t), clearInterval(t)));
    obs?.disconnect();
    loafObs?.disconnect();
    document.removeEventListener("visibilitychange", onHide);
    canvas.removeEventListener("webglcontextlost", onLost);
  };
}
