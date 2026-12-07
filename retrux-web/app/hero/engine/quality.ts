import type { QualityProfile, TierName } from "./types";

/**
 * GPU tiers and an adaptive render-scale controller (in the spirit of
 * igloo.inc's: small steps, long windows, freezes after repeated flips).
 */

/**
 * User, 19 Nov (on an iPhone and a friend's phone): "malah show ice yang lama" = phones still showed the round-10 ice.
 * Phones are T0, which kept the round-10 ice / orb / crystals for frame budget (the traced section cost x1.26-1.45 of the
 * round-10 T0 ice). T0 now runs the round-11 look at its minimum (ice march 3, orb 8 with the round-11 fills); the
 * adaptive render scale absorbs the cost. `?t0ice=r10` restores the round-10 T0 hero exactly.
 */
const T0_R10 = typeof location !== "undefined" && new URLSearchParams(location.search).get("t0ice") === "r10";

export const PROFILES: Record<TierName, QualityProfile> = {
  T0: {
    tier: "T0",
    maxDpr: 1,
    minScale: 0.6,
    maxScale: 0.85,
    msaa: 0,
    refractionScale: 0.5,
    backDepthScale: 0,
    reflectionScale: 0.25,
    ice: { marchSteps: T0_R10 ? 2 : 3, dispersionTaps: 1, bubbles: false },
    iceBehindIce: false,
    orb: { marchSteps: 8, r11: !T0_R10 },
    // The 18 authored crystals only: the reference shows two belts of 9, nothing more.
    shards: { count: 18 },
    post: { bloomLevels: 4, fxaa: true, grain: false, chromatic: false },
  },
  T1: {
    tier: "T1",
    maxDpr: 1.25,
    minScale: 0.7,
    maxScale: 1,
    // MSAA is cheap on the tile-based Apple GPUs this tier targets, and the ring silhouettes need it.
    msaa: 4,
    refractionScale: 0.5,
    backDepthScale: 0.5,
    reflectionScale: 0.5,
    ice: { marchSteps: 4, dispersionTaps: 1, bubbles: false }, // dispersion fringes read as opal (QC round 2)
    iceBehindIce: true,
    orb: { marchSteps: 16 },
    shards: { count: 18 },
    // MSAA covers the edges; FXAA on top only softened them.
    post: { bloomLevels: 5, fxaa: false, grain: true, chromatic: true },
  },
  T2: {
    tier: "T2",
    maxDpr: 1.5,
    minScale: 0.85,
    maxScale: 1,
    msaa: 4,
    refractionScale: 0.5,
    backDepthScale: 1,
    reflectionScale: 0.5,
    ice: { marchSteps: 8, dispersionTaps: 3, bubbles: true },
    iceBehindIce: true,
    orb: { marchSteps: 24 },
    shards: { count: 18 },
    post: { bloomLevels: 6, fxaa: false, grain: true, chromatic: true },
  },
};

/**
 * 22 Nov (client's iPhone Safari recording: "overall low ress, flicker or glitch everywhere"): on phones T0 rendered at DPR 1 x
 * 0.6-0.85, i.e. a 250-350 px wide image stretched over an 828 px screen. Touch devices now render T0 at up to DPR 2: the
 * governor starts at 0.6 (DPR 1.2, twice the old maximum's pixels), rises to 1 in two steps while the frame rate holds and only
 * goes down while that buys frame rate, to 0.4 (DPR 0.8, the old maximum). Desktop T0 (integrated GPUs, DPR 1 screens) keeps its profile. `?t0res=r11` restores the old phone profile exactly.
 */
export function profileFor(tier: TierName): QualityProfile {
  const base = PROFILES[tier];
  if (!base || tier !== "T0" || typeof navigator === "undefined" || !(navigator.maxTouchPoints > 0)) return base;
  if (typeof location !== "undefined" && new URLSearchParams(location.search).get("t0res") === "r11") return base;
  return { ...base, maxDpr: 2, minScale: 0.4, maxScale: 1, startScale: 0.6, maxPixels: touchPixelBudget() };
}

/**
 * UAT (3-4 Dec). Rahul's iPhone: smooth for two holds, then 15-19 fps from the third: iOS caps rAF at 60, so the governor read
 * every idle window as headroom and stepped 0.6 -> 0.8 -> 1.0 (DPR 2, ~1.3 MP), and the holds (the camera dollies into the ice,
 * the costliest frames) could not hold that. Fikri's Galaxy Tab S7+: 4-5 fps: a tablet reaches the 1920x1080 buffer cap, so
 * scale 1 drew ~2 MP of T0 ice on a phone GPU. Phones and tablets on T0 now keep the render target within a pixel budget,
 * 0.8 MP (iPhone 14 ~0.78 of its DPR-2 buffer, i.e. DPR ~1.56; still 2.4x the 0.33 MP the client called low-res on 22 Nov).
 * `?pxcap=0` lifts it (the previous profile), `?pxcap=1.2` sets it in MP.
 */
function touchPixelBudget(): number | undefined {
  const q = typeof location !== "undefined" ? new URLSearchParams(location.search).get("pxcap") : null;
  if (q === "0") return undefined;
  const mp = Number(q);
  return (mp > 0 ? Math.min(mp, 8) : 0.8) * 1e6;
}

/**
 * `?gov=r11` restores the round-11 governor exactly (no gain check, 4 flips); `?gov=v2` the governor before UAT (v2). The touch
 * pixel budget is its own switch: the whole pre-UAT render size on phones / tablets is `?gov=v2&pxcap=0`.
 */
const GOV_PARAM = typeof location !== "undefined" ? new URLSearchParams(location.search).get("gov") : null;
const GOV_R11 = GOV_PARAM === "r11";
/**
 * Governor v3 (UAT, 3-4 Dec; default). What v2 got wrong on the testers' machines:
 *  - Salza's Legion (3-5 fps) and Ariel's Vivobook (13 fps): v2 kept a step down only if it bought max(2.5 fps, 6 %); at 4 fps a
 *    0.1 step buys ~1 fps (25 %), so it went back to full size and pinned there for the session. v3 judges the gain relative
 *    (>= 4 %, or 2.5 fps).
 *  - Nothing reacted before the opener had ended (3.4 s) and every decision waited 3 s: v3 decides every 1.5 s while the frame
 *    rate is below 30, steps 0.2 below 24, also during the opener, and may then go below the tier's floor to an emergency floor
 *    (minScale - 0.2): blurrier but alive.
 *  - A step up was never checked (Rahul's iPhone): v3 steps up only on windows without a hold whose slowest third holds the
 *    refresh rate, and takes a step up back (and stops rising) when the next decision lost >= 7 %.
 *  - The step-down test used the mean, which hid the holds: v3 also steps down when the slowest third of the windows is below 45.
 *  - A device that cannot draw the scene even at the emergency floor (< 10 fps for two decisions) is reported (onUnplayable):
 *    the page keeps rendering by default (user, 6 Dec); `?lowfps=poster` shows the poster instead.
 */
export const GOV_V3 = !GOV_R11 && GOV_PARAM !== "v2";
/** v3: frame rate under which the hero counts as unplayable at the emergency floor. */
const UNPLAYABLE_FPS = 10;

/**
 * UAT (3-4 Dec): AMD's unnamed APU graphics ("AMD Radeon(TM) Graphics", "Radeon Vega 8 Graphics": Ryzen laptops such as the
 * Legion / Vivobook class the testers used) fell through to the T1 default (MSAA 4, ice behind ice, full-size targets).
 * They are integrated GPUs: T0. Named ones ("Radeon 780M Graphics") keep the default. `?tierrules=v2` restores the old rules.
 */
const APU_RULE = typeof location === "undefined" || new URLSearchParams(location.search).get("tierrules") !== "v2";

const RULES: [RegExp, TierName][] = [
  [/swiftshader|llvmpipe|software|basic render|microsoft basic/i, "T0"],
  ...(APU_RULE ? ([[/radeon\s*(vega\s*\d+\s*)?graphics|radeon\s*r[4-7]\s*graphics/i, "T0"]] as [RegExp, TierName][]) : []),
  [/rtx|quadro rtx|titan|rx\s*[67]\d{3}|radeon pro w[67]|arc\s*a[57]\d{2}|apple m\d (pro|max|ultra)/i, "T2"],
  [/iris\s*xe|arc\s*a3\d{2}|apple m\d|apple gpu.*m\d|gtx\s*(9|10|16)\d{2}|mx\s*\d{3}|rx\s*[45]\d{2}|vega|radeon.*(r9|rx)/i, "T1"],
  [/intel.*(hd|uhd|iris(\(r\))?\s*(plus|pro)?)|adreno|mali|powervr|apple gpu/i, "T0"],
];

/** Classifies the GPU from the unmasked renderer string (ANGLE strings included). */
export function detectTier(gl: WebGL2RenderingContext): { tier: TierName; gpu: string; reason: string } {
  let gpu = "unknown";
  try {
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    gpu = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch {
    // Some browsers throw on the debug extension; fall back to heuristics.
  }
  const clean = gpu.replace(/^ANGLE \(/i, "").replace(/\(R\)|\(TM\)/gi, "").replace(/\s+/g, " ");
  let tier: TierName = "T1";
  let reason = "default";
  for (const [re, t] of RULES) {
    if (re.test(clean)) {
      tier = t;
      reason = `renderer matches ${re.source.slice(0, 40)}`;
      break;
    }
  }
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { deviceMemory?: number }) : undefined;
  // Safari reports every Apple Silicon GPU as "Apple GPU": desktop Macs are at least M1 class.
  if (/^apple gpu$/i.test(clean.trim()) && nav && nav.maxTouchPoints === 0 && /mac/i.test(nav.userAgent)) {
    tier = "T1";
    reason = "Safari on an Apple Silicon Mac";
  }
  const cores = nav?.hardwareConcurrency ?? 8;
  const mem = nav?.deviceMemory ?? 8;
  if (tier !== "T0" && (cores <= 4 || mem <= 4) && /intel|adreno|mali|apple gpu/i.test(clean)) {
    tier = "T0";
    reason += `; downgraded (cores ${cores}, memory ${mem} GB)`;
  }
  if (typeof location !== "undefined") {
    const forced = new URLSearchParams(location.search).get("tier");
    if (forced === "T0" || forced === "T1" || forced === "T2") {
      tier = forced;
      reason = "forced by ?tier=";
    }
  }
  return { tier, gpu: clean, reason };
}

export class AdaptiveScale {
  private _scale: number;
  private windowMs = 0;
  private windowFrames = 0;
  private samples: number[] = [];
  private startedAt = -1;
  private lastDecision = 0;
  private highStreak = 0;
  private lastDir = 0;
  private flips = 0;
  /** `?scale=0.75` pins the render scale (validation captures, perf comparisons). */
  private locked = false;
  /**
   * Governor v2: the last step down, waiting for its effect ({ from: the scale before it, fps: the frame rate before it; v3 also
   * held: whether that window had a hold }).
   */
  private pending: { from: number; fps: number; held?: boolean } | null = null;
  /** Governor v2: a step down bought no frame rate (the device is not fill-bound): the scale went back and stays. */
  private pinned = false;
  /** Governor v2: a step down that did buy frame rate has happened: going back up needs a long, steady surplus. */
  private dropped = false;
  /** Governor v2: frames up to this time are not measured (the re-allocation hitch and the mixed window right after a change). */
  private skipUntil = 0;
  /** v3: the last step up, waiting for its effect. */
  private pendingUp: { from: number; fps: number } | null = null;
  /** v3: highest scale allowed (the profile's maximum, the pixel budget, a step up that did not hold). */
  private ceiling: number;
  private budgetCeiling = Infinity;
  /** v3: a hold happened in the current decision window (no step up from it). */
  private heldInWindow = false;
  /** v3: consecutive decisions below UNPLAYABLE_FPS at the emergency floor. */
  private lowStreak = 0;
  private reported = false;
  /** v3: called once when even the emergency floor cannot reach UNPLAYABLE_FPS. */
  onUnplayable: ((fps: number) => void) | null = null;

  constructor(private profile: QualityProfile) {
    this.ceiling = profile.maxScale;
    this._scale = Math.min(profile.maxScale, Math.max(profile.minScale, profile.startScale ?? profile.maxScale));
    const forced = typeof location !== "undefined" ? Number(new URLSearchParams(location.search).get("scale")) : NaN;
    if (forced > 0) {
      this._scale = Math.min(1, Math.max(0.25, forced));
      this.locked = true;
    }
  }

  get scale() {
    return this._scale;
  }

  /** Diagnostics: governor version and flags. */
  get status(): string {
    const v = GOV_R11 ? "r11" : GOV_V3 ? "v3" : "v2";
    const f = [this.locked && "locked", this.pinned && "pinned", this.dropped && "dropped", this.reported && "unplayable"].filter(Boolean).join(",");
    const cap = Math.min(this.ceiling, this.budgetCeiling);
    return `gov ${v}${f ? ` [${f}]` : ""} cap ${cap.toFixed(2)}`;
  }

  /** v3: the emergency floor (below the tier's minScale, reached only under 30 fps). */
  private get floor() {
    return Math.max(0.35, this.profile.minScale - 0.2);
  }

  /**
   * The pixel budget for this buffer size (call from resize, before reading `scale`): caps the scale at
   * sqrt(maxPixels / bufferPixels). Returns true when that lowered the current scale.
   */
  fitBudget(bufferPixels: number): boolean {
    const budget = this.profile.maxPixels;
    if (!budget || this.locked || bufferPixels <= 0) return false;
    // Rounded down to the governor's 0.05 grid, so a budget never makes odd sizes.
    this.budgetCeiling = Math.max(this.floor, Math.floor(Math.sqrt(budget / bufferPixels) * 20) / 20);
    if (this._scale > this.budgetCeiling + 1e-3) {
      this._scale = this.budgetCeiling;
      return true;
    }
    return false;
  }

  reset() {
    this.windowMs = 0;
    this.windowFrames = 0;
    this.samples = [];
    this.startedAt = -1;
    this.highStreak = 0;
    this.heldInWindow = false;
    // (v3: a pending check never spans a pause: its "before" was measured in another situation.)
    if (GOV_V3) {
      this.pending = null;
      this.pendingUp = null;
    }
  }

  /**
   * Feed one frame; returns true when the scale changed. v3 also takes whether the opener has ended (before that only the
   * emergency rules act) and whether a hold is on (no step up from a window with a hold).
   */
  update(frameMs: number, nowMs: number, introDone = true, holding = false) {
    if (this.locked) return false;
    if (this.startedAt < 0) {
      this.startedAt = nowMs;
      this.lastDecision = nowMs;
    }
    if (GOV_V3) return this.updateV3(frameMs, nowMs, introDone, holding);
    if (nowMs - this.startedAt < 2000 || this.flips >= 4) return false;
    if (!GOV_R11 && nowMs < this.skipUntil) return false;
    this.windowMs += frameMs;
    this.windowFrames++;
    if (this.windowMs >= 500) {
      this.samples.push((this.windowFrames * 1000) / this.windowMs);
      this.windowMs = 0;
      this.windowFrames = 0;
    }
    if (nowMs - this.lastDecision < 3000 || this.samples.length < 5) return false;
    this.lastDecision = nowMs;
    const fps = this.samples.reduce((a, b) => a + b, 0) / this.samples.length;
    this.samples = [];
    const { minScale, maxScale } = this.profile;
    let dir = 0;
    // Governor v2 (22 Nov, client: "flicker" on desktop, a 250 px wide image on the iPhone): a lower render scale is only worth
    // its blur when it buys frame rate. (1) Each step down is checked at the next decision: with less than max(2.5 fps, 6 %)
    // gained, the frame is not fill-bound (a CPU / compositor limit, a 30 fps cap, a recording): the scale goes back and is
    // pinned for the session. (2) After a step down that did help, the scale only rises again after six steady decisions
    // above 58 fps, and two direction changes end the hunting (each change re-allocates every target: a visible pop).
    if (!GOV_R11) {
      if (this.pinned) return false;
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        if (fps - p.fps < Math.max(2.5, 0.06 * p.fps)) {
          this._scale = p.from;
          this.pinned = true;
          this.highStreak = 0;
          this.settle(nowMs);
          return true;
        }
        this.dropped = true;
      }
      if (this.flips >= 2) return false;
    }
    if (fps < 50 && this._scale > minScale + 1e-3) {
      if (!GOV_R11) this.pending = { from: this._scale, fps };
      this._scale = Math.max(minScale, this._scale - 0.1);
      dir = -1;
      this.highStreak = 0;
    } else if (fps > 58) {
      this.highStreak++;
      if (this.highStreak >= (!GOV_R11 && this.dropped ? 6 : 2) && this._scale < maxScale - 1e-3) {
        // (v2: a session that never had to step down rises in steps of 0.2: two pops to the maximum instead of eight.)
        this._scale = Math.min(maxScale, this._scale + (!GOV_R11 && !this.dropped ? 0.2 : 0.05));
        dir = 1;
        this.highStreak = 0;
      }
    } else {
      this.highStreak = 0;
    }
    if (dir !== 0) {
      if (this.lastDir !== 0 && dir !== this.lastDir) this.flips++;
      this.lastDir = dir;
      if (!GOV_R11) this.settle(nowMs);
      return true;
    }
    return false;
  }

  private updateV3(frameMs: number, nowMs: number, introDone: boolean, holding: boolean) {
    // The first frames carry the upload / first-use hitches: not the scene's speed.
    if (nowMs - this.startedAt < 1500 || nowMs < this.skipUntil) return false;
    if (holding) this.heldInWindow = true;
    this.windowMs += frameMs;
    this.windowFrames++;
    if (this.windowMs >= 500) {
      this.samples.push((this.windowFrames * 1000) / this.windowMs);
      this.windowMs = 0;
      this.windowFrames = 0;
    }
    const n = this.samples.length;
    if (n < 3) return false;
    const recent = (this.samples[n - 1] + this.samples[n - 2] + this.samples[n - 3]) / 3;
    const urgent = recent < 30;
    if (urgent ? nowMs - this.lastDecision < 1500 : nowMs - this.lastDecision < 3000 || n < 5) return false;
    // During the opener only the emergency rules act (a step there is a visible pop; below 30 fps it is the lesser evil).
    if (!introDone && !urgent) return false;
    this.lastDecision = nowMs;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const fps = this.samples.reduce((a, b) => a + b, 0) / n;
    const third = Math.max(1, Math.round(n / 3));
    const low = sorted.slice(0, third).reduce((a, b) => a + b, 0) / third;
    const held = this.heldInWindow;
    this.samples = [];
    this.heldInWindow = false;
    const { minScale } = this.profile;
    const top = Math.min(this.ceiling, this.budgetCeiling);
    const from = this._scale;

    // A step up that did not hold: back, and no more rising this session. (A hold in the window after it counts: the hold is
    // the moment the frame rate matters most, so a scale that cannot keep it there is not one to keep.)
    if (this.pendingUp) {
      const p = this.pendingUp;
      this.pendingUp = null;
      if (fps < p.fps * 0.93 && fps < 57) {
        this.ceiling = p.from;
        this._scale = p.from;
        this.settle(nowMs);
        return true;
      }
    }
    // A step down that bought nothing (not fill-bound: CPU, compositor, a capture): back, pinned. Only judged when both windows
    // had a hold or neither did: a hold costs frames of its own, so a mixed pair says nothing about the scale (the step stays,
    // unjudged; the next decisions go on from it).
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      if (p.held !== held) {
        // (inconclusive)
      } else if (fps < p.fps * 1.04 && fps - p.fps < 2.5) {
        this._scale = p.from;
        this.pinned = true;
        this.settle(nowMs);
        if (p.from <= this.floor + 1e-3) this.checkUnplayable(fps);
        return true;
      } else {
        this.dropped = true;
      }
    }

    // The emergency floor, and the hero can still not be drawn: report it.
    if (this._scale <= this.floor + 1e-3 || (this.pinned && fps < UNPLAYABLE_FPS)) this.checkUnplayable(fps);
    else this.lowStreak = 0;
    if (this.pinned) return false;

    const bottom = fps < 30 ? this.floor : minScale;
    if ((fps < 50 || low < 45) && this._scale > bottom + 1e-3) {
      this.pending = { from: this._scale, fps, held };
      this._scale = Math.max(bottom, this._scale - (fps < 24 ? 0.2 : 0.1));
      this.highStreak = 0;
    } else if (introDone && !held && low > 56 && this._scale < top - 1e-3) {
      this.highStreak++;
      if (this.highStreak >= (this.dropped ? 6 : 2)) {
        this.pendingUp = { from: this._scale, fps };
        this._scale = Math.min(top, this._scale + (this.dropped ? 0.05 : 0.1));
        this.highStreak = 0;
      }
    } else if (low <= 56) {
      this.highStreak = 0;
    }
    if (this._scale === from) return false;
    this.settle(nowMs);
    return true;
  }

  private checkUnplayable(fps: number) {
    if (fps >= UNPLAYABLE_FPS) {
      this.lowStreak = 0;
      return;
    }
    this.lowStreak++;
    if (this.lowStreak >= 2 && !this.reported) {
      this.reported = true;
      this.onUnplayable?.(fps);
    }
  }

  /** Governor v2: after a scale change, start a clean measurement 0.7 s later (the change's own hitch is not the new scale's speed). */
  private settle(nowMs: number) {
    this.skipUntil = nowMs + 700;
    this.windowMs = 0;
    this.windowFrames = 0;
    this.samples = [];
  }
}

/**
 * P4 lanes (20 Nov): a lane writes its shader changes as `#ifdef <name>` blocks (with `#else` holding the line it replaces). When
 * the lane is off (its URL switch, or a tier it does not run on) the blocks are resolved here, `#else` parts kept and the rest
 * dropped, so the program source is byte-identical to the build without the lane (ident: every linked program, not only pixels).
 * On, the source is returned as is (the material then defines `<name>`).
 */
export function laneSource(src: string, name: string, on: boolean): string {
  if (on) return src;
  const out: string[] = [];
  // One entry per open #if: `mine` for `#ifdef <name>`, `keep` whether its current branch is emitted (off: only the #else part).
  const stack: { mine: boolean; keep: boolean }[] = [];
  const emitting = () => stack.every((s) => !s.mine || s.keep);
  for (const line of src.split("\n")) {
    const t = line.trim();
    if (t.startsWith("#if")) {
      const mine = t === `#ifdef ${name}`;
      if (!mine && emitting()) out.push(line);
      stack.push({ mine, keep: false });
    } else if (t.startsWith("#else")) {
      const top = stack[stack.length - 1];
      if (top?.mine) top.keep = true;
      else if (emitting()) out.push(line);
    } else if (t.startsWith("#endif")) {
      const top = stack.pop();
      if (!top?.mine && emitting()) out.push(line);
    } else if (emitting()) {
      out.push(line);
    }
  }
  return out.join("\n");
}

/** True when even the minimum scale cannot hold ~28 fps: the engine should drop a tier. */
export function suggestDowngrade(profile: QualityProfile, scale: number, avgFps: number) {
  return profile.tier !== "T0" && scale <= profile.minScale + 1e-3 && avgFps < 28;
}
