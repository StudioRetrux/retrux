import { clamp } from "../math";
import { BEAR_LOADER_CSS, BEAR_OUT_BEAT_MS, injectStyles, LOADER_DISSOLVE_MS } from "./styles";

/*
 * Page loader (client, 30 Nov 2026). Layout: Figma 2997:1714 "D/Loader". Motion: "01. Logo/Logo Animation/Retrux Logo -
 * Potrait.mp4" (1080 x 1920, 30 fps), frame for frame:
 *   KF01 (frame 7) -> KF02 (frame 25) -> on to frame 35: the clip blinks once on its way (frames 31..34);
 *   still loading: the head holds on frame 35 (eyes open) and blinks every few s with the clip's own eyelids (31..34) and
 *   nothing else: the clip's head still drifts through 31..35, so an idle blink draws frame 35 with only the eye area taken
 *   from its blink cell (the clip's lids aligned to frame 35's eye; client, 1 Dec: "pas kedip ga gerakin apa apa kecuali
 *   kedipannya");
 *   loaded: it plays on to KF3 (frame 46). After KF3 the clip turns into the "R"; that part is never drawn.
 * The way out is the previous loader's dissolve (client: "fade kaya awal"; blur under the paper, the paper fades, the content
 * fades and rises 16 px), started WITH the run to KF3, never after it ("paralel ... seamless, momentum, ga ada stop freeze di
 * kf3"): the dissolve starts one beat (150 ms) after the head starts towards KF3, so KF3 arrives while everything already
 * moves. The scene's opener starts as the paper starts to go, from white, as before.
 *
 * The bear is drawn in a worker on an OffscreenCanvas (WebGL2): while the scene loads, the main thread has 0.3..0.9 s long
 * tasks and a main-thread player froze through them. Frames come from one sprite (public/hero/loader/bear.webp: frames
 * 7..46, then the 4 idle-blink eye cells, cells of 324 x 256 video px cut at (415, 829), 8 per row, on white); the shader turns the white paper into alpha
 * (alpha = 1 - min(rgb), colour = (c - min) / alpha), so the mark sits on the page's gradient with no box, as on the clip's
 * paper. Without OffscreenCanvas / WebGL2 in workers the same clip plays on a 2D canvas on the main thread.
 */

const FPS = 30;
const FIRST = 7; // KF01
const IDLE = 35; // eyes open again after the clip's blink: the pose held while loading (KF02 + 10 frames of settle)
const LAST = 46; // KF3
const BLINK = [31, 32, 33, 34, 35];
/** The idle blink's eye cells (BLINK[0..3]) follow the clip's frames in the sprite: frame 35 with the clip's lids of 31..34. */
const BLINK_CELL = LAST - FIRST + 1;
/** The idle blink only touches this box of the cell (x0, y0, x1, y1, cell px): it ramps in over EYE_FEATHER px, frame 35 outside. */
const EYE: [number, number, number, number] = [176, 32, 233, 60];
const EYE_FEATHER = 3;
const CELL_W = 324;
const CELL_H = 256;
const COLS = 8;
const SPRITE_W = 2592;
const SPRITE_H = 1536;
const CROP_X = 415;
const CROP_Y = 829;
const VIDEO_CX = 540;
const VIDEO_CY = 960;
/** Figma 2997:1714: the 1080 px video frame is drawn 510 px wide and centred in the 1440 x 780 frame. */
const FIG_SCALE = 510 / 1080;
/** If the sprite has not arrived this long after the reveal was asked for, the loader goes on without the mark. */
const SPRITE_WAIT_MS = 2500;
/** The scene draws this many frames under the paper before it rests (its first frames are the heaviest). */
const SCENE_WARM = 3;
/**
 * Then the bear goes once the GPU has drained (judge panel 30 Nov: the run to KF3 lost frames while the GPU still worked
 * off the scene's frames): this many page frames in a row, each under DRAINED_MS, at most DRAIN_MAX_MS after the rest.
 */
const DRAINED_FRAMES = 3;
/**
 * "Drained" adapts to the display: a frame counts if it is <= max(DRAINED_MS, 1.25 x the page's usual frame), the usual frame
 * being the 20th percentile of the last page frames (long tasks are the slow outliers), so 30, 60 and 120 Hz all pass.
 */
const DRAINED_MS = 20;
const FRAME_HISTORY = 60;
const DRAIN_MAX_MS = 700;
/** The scene resumes with its opener once KF3 is drawn (at most this long after the dissolve starts). */
const OPEN_MAX_MS = 320;
/**
 * The opener's pre-roll: the previous loader started it ~0.3 s before its paper went, and KF3 is drawn ~0.2 s into the
 * dissolve, where the scene resumes. The opener is posed this far in under the paper (time standing still) and resumes from
 * that very frame, so the dissolve never shows the camera catching up (client, 1 Dec: it showed a quick dolly in, then out).
 */
const INTRO_PREROLL_S = 0.5;
/**
 * Ending the bear's worker stalls the page ~100-230 ms however it is done (the page waits for the worker thread, which waits
 * for the GPU; judge panels 30 Nov, rounds 1 and 2). So it never ends while the page is on screen: at teardown it stops
 * drawing, TRIM_AFTER_MS later it frees its sprite texture, and its context goes only when the page is hidden or left.
 */
const TRIM_AFTER_MS = 4500;

/** `?ldqa=1`: QA hooks (frame on screen as data attributes). `?ldgl=0`: the bear on the main thread (2D). */
const params = typeof location !== "undefined" ? new URLSearchParams(location.search) : null;
const QA = !!params?.has("ldqa");
const NO_WORKER = params?.get("ldgl") === "0" || params?.get("ldworker") === "0";

type ClipCfg = {
  fps: number;
  first: number;
  idle: number;
  last: number;
  blink: number[];
  /** Sprite cell of the idle blink's first eye frame (blink[0]); idle blinks draw cell idle with the eye box from there. */
  blinkCell: number;
  eye: [number, number, number, number];
  eyeFeather: number;
  /** Idle blinks: the first firstMin..firstMax ms after the held pose is reached, then every gapMin..gapMax ms, sometimes twice in a row (probability dbl). */
  firstMin: number;
  firstMax: number;
  gapMin: number;
  gapMax: number;
  dbl: number;
  /**
   * The run to KF3 fades the bear out on its own way there (ms of the run, its first frame at 0, KF3 at 10 frames = 333 ms):
   * full until outFrom, gone at outTo (smoothstep). KF3 is the last pose drawn, at ~0.13, and never stands still on screen
   * (client, 1 Dec: "jangan sampe user liat kf3 nya diem"; it used to land at ~0.8 and hold through the dissolve).
   */
  outFrom: number;
  outTo: number;
  cellW: number;
  cellH: number;
  cols: number;
};

const CLIP: ClipCfg = {
  fps: FPS,
  first: FIRST,
  idle: IDLE,
  last: LAST,
  blink: BLINK,
  blinkCell: BLINK_CELL,
  eye: EYE,
  eyeFeather: EYE_FEATHER,
  firstMin: 800,
  firstMax: 1200,
  gapMin: 2200,
  gapMax: 3800,
  dbl: 0.2,
  outFrom: 100,
  outTo: 400,
  cellW: CELL_W,
  cellH: CELL_H,
  cols: COLS,
};

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * The clip on a WebGL2 canvas of one cell (324 x 256). Self-contained (no outside references): it runs in the worker from
 * its source text. Returns null without WebGL2. Loads its sprite itself (url), so the bear's first frame never waits for
 * the main thread. Messages in: go {jump}, stop (stop drawing), release (let the context go and end the worker).
 * Out: ready, frame {i, t}, spritefail.
 */
function bearGL(canvas: any, cfg: ClipCfg & { spriteW: number; spriteH: number; url: string }, post: (m: any) => void, raf: (cb: (t: number) => void) => void) {
  // The sprite first: its fetch and decode run while the context and the shader are set up.
  const spriteReady = fetch(cfg.url)
    .then((r) => {
      if (!r.ok) throw new Error("sprite " + r.status);
      return r.blob();
    })
    .then((b) => createImageBitmap(b, { premultiplyAlpha: "none", colorSpaceConversion: "none" }));
  spriteReady.catch(() => undefined);
  const gl: WebGL2RenderingContext | null = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
  if (!gl) return null;
  const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
  const FS = `#version 300 es
precision highp float;
uniform sampler2D uSprite;
uniform vec2 uCell;
uniform float uCols;
uniform float uFrame;
uniform float uEyeFrame;
uniform vec4 uEye;
uniform float uFeather;
uniform float uA;
out vec4 o;
vec3 cellAt(float f, ivec2 px) {
  ivec2 cell = ivec2(int(mod(f, uCols)), int(floor(f / uCols)));
  return texelFetch(uSprite, cell * ivec2(uCell) + px, 0).rgb;
}
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  px.y = int(uCell.y) - 1 - px.y;
  vec3 c = cellAt(uFrame, px);
  if (uEyeFrame >= 0.0) {
    vec2 p = vec2(px) + 0.5;
    float w = clamp(min(min(p.x - uEye.x, uEye.z - p.x), min(p.y - uEye.y, uEye.w - p.y)) / uFeather, 0.0, 1.0);
    if (w > 0.0) c = mix(c, cellAt(uEyeFrame, px), w);
  }
  float m = min(c.r, min(c.g, c.b));
  float a = 1.0 - m;
  if (a < 0.012) { o = vec4(0.0); return; }
  vec3 f = (c - m) / a;
  a *= uA;
  o = vec4(f * a, a);
}`;
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader");
    return s;
  };
  const prog = gl.createProgram()!;
  try {
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || "link");
  } catch (err) {
    post({ type: "log", msg: String(err) });
    return null;
  }
  gl.useProgram(prog);
  gl.bindVertexArray(gl.createVertexArray());
  const uFrame = gl.getUniformLocation(prog, "uFrame");
  const uEyeFrame = gl.getUniformLocation(prog, "uEyeFrame");
  const uA = gl.getUniformLocation(prog, "uA");
  gl.uniform4f(gl.getUniformLocation(prog, "uEye"), cfg.eye[0], cfg.eye[1], cfg.eye[2], cfg.eye[3]);
  gl.uniform1f(gl.getUniformLocation(prog, "uFeather"), cfg.eyeFeather);
  gl.uniform1i(gl.getUniformLocation(prog, "uSprite"), 0);
  gl.uniform2f(gl.getUniformLocation(prog, "uCell"), cfg.cellW, cfg.cellH);
  gl.uniform1f(gl.getUniformLocation(prog, "uCols"), cfg.cols);
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.viewport(0, 0, cfg.cellW, cfg.cellH);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);

  let hasSprite = false;
  let bornAt = -1;
  let cur = cfg.first;
  let drawn = -1;
  let drawnA = -1;
  let queue: number[] = [];
  let completing = false;
  let stopped = false;
  let last = -1;
  let clock = 0;
  let lastAt = -1;
  // Set at the first idle blink: from then on blink frames move the eyelids only (the intro's blink plays the clip as is).
  let idling = false;
  const gap = () => cfg.gapMin + Math.random() * (cfg.gapMax - cfg.gapMin);
  let blinkIn = cfg.firstMin + Math.random() * (cfg.firstMax - cfg.firstMin);
  const range = (a: number, b: number) => {
    const r: number[] = [];
    for (let i = a; i <= b; i++) r.push(i);
    return r;
  };
  /** The eye cell an idle blink frame takes its eye box from, or -1 (the frame's own cell, whole). */
  const eyeOf = (i: number) => (idling && i >= cfg.blink[0] && i < cfg.idle ? cfg.blinkCell + i - cfg.blink[0] : -1);
  /** The run to KF3's fade-out (cfg.outFrom / outTo) at rAF time t: by the run's own progress, so a late frame stays in step. */
  const outAlpha = (t: number) => {
    if (!completing || cur <= cfg.idle) return 1;
    const stepMs = 1000 / cfg.fps;
    if (cur >= cfg.last && lastAt < 0) lastAt = t;
    const ms = cur >= cfg.last ? (cfg.last - cfg.idle - 1) * stepMs + (t - lastAt) : (cur - cfg.idle - 1) * stepMs + clock;
    const x = Math.min(1, Math.max(0, (ms - cfg.outFrom) / (cfg.outTo - cfg.outFrom)));
    return 1 - x * x * (3 - 2 * x);
  };
  const show = (i: number) => {
    cur = i;
    post({ type: "frame", i, t: performance.timeOrigin + performance.now() });
  };
  const step = () => {
    if (queue.length) {
      show(queue.shift()!);
      return;
    }
    if (completing) {
      if (cur < cfg.last) {
        queue = range(cur + 1, cfg.last);
        show(queue.shift()!);
      }
      return;
    }
    blinkIn -= 1000 / cfg.fps;
    if (blinkIn <= 0) {
      idling = true;
      queue = cfg.blink.slice();
      blinkIn = Math.random() < cfg.dbl ? 200 : gap();
      show(queue.shift()!);
    }
  };
  const frame = (t: number) => {
    if (stopped) return;
    if (last < 0) last = t;
    clock += Math.min(100, t - last);
    last = t;
    const stepMs = 1000 / cfg.fps;
    let n = 0;
    while (clock >= stepMs && n < 2) {
      clock -= stepMs;
      step();
      n++;
    }
    if (n === 2) clock = Math.min(clock, stepMs);
    // The head fades in over 0.22 s when it first appears (KF01), and out on its run to KF3.
    const a = Math.min(1, (t - bornAt) / 220) * outAlpha(t);
    const eye = eyeOf(cur);
    const key = eye >= 0 ? 1000 + cur : cur;
    if (key !== drawn || a !== drawnA) {
      gl.uniform1f(uFrame, (eye >= 0 ? cfg.idle : cur) - cfg.first);
      gl.uniform1f(uEyeFrame, eye);
      gl.uniform1f(uA, a);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (drawn < 0) post({ type: "ready" });
      drawn = key;
      drawnA = a;
    }
    raf(frame);
  };
  const onSprite = (bitmap: any) => {
    if (stopped || hasSprite) return;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    if (bitmap.close) bitmap.close();
    hasSprite = true;
    show(cfg.first);
    queue = range(cfg.first + 1, completing ? cfg.last : cfg.idle);
    raf((t) => {
      bornAt = t;
      last = t;
      frame(t);
    });
  };
  spriteReady.then(onSprite).catch((err) => post({ type: "spritefail", msg: String(err) }));
  return {
    msg(m: any) {
      if (m.type === "go") {
        completing = true;
        if (m.jump && hasSprite) {
          queue = [];
          show(cfg.last);
        }
      } else if (m.type === "stop") {
        stopped = true;
      } else if (m.type === "trim") {
        // The sprite's texture goes (13 MB); the context stays until the page is hidden.
        stopped = true;
        gl.deleteTexture(tex);
      } else if (m.type === "release") {
        // The context goes on this thread (it waits for the GPU here, never on the page's thread), then the worker ends.
        stopped = true;
        if (gl.isTexture(tex)) gl.deleteTexture(tex);
        const lose = gl.getExtension("WEBGL_lose_context");
        if (lose) lose.loseContext();
        post({ type: "released" });
        return true;
      }
      return false;
    },
  };
}

/** The worker's message glue (self-contained, gets the renderer as an argument). */
function bearWorkerGlue(make: typeof bearGL) {
  const g = self as any;
  let api: { msg(m: any): boolean } | null = null;
  const raf =
    typeof g.requestAnimationFrame === "function"
      ? (cb: (t: number) => void) => g.requestAnimationFrame(cb)
      : (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16);
  g.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (m.type === "init") {
      try {
        api = make(m.canvas, m.cfg, (x: any) => g.postMessage(x), raf);
      } catch (err) {
        g.postMessage({ type: "log", msg: String(err) });
        api = null;
      }
      if (!api) g.postMessage({ type: "fail" });
    } else if (api?.msg(m) && m.type === "release") {
      setTimeout(() => g.close(), 0);
    } else if (!api && m.type === "release") g.close();
  };
}

/** The clip on a 2D canvas on the main thread (no OffscreenCanvas / WebGL2 in workers). */
function bearPlayer2D(cfg: ClipCfg, ctx: CanvasRenderingContext2D, sprite: CanvasImageSource, work: CanvasRenderingContext2D, onFrame: (i: number) => void) {
  const frames = new Map<number, ImageData>();
  let cur = -1;
  let queue: number[] = [];
  let completing = false;
  let stopped = false;
  let last = -1;
  let clock = 0;
  let lastAt = -1;
  let shownA = 1;
  let idling = false;
  const gap = () => cfg.gapMin + Math.random() * (cfg.gapMax - cfg.gapMin);
  let blinkIn = cfg.firstMin + Math.random() * (cfg.firstMax - cfg.firstMin);
  const range = (a: number, b: number) => {
    const r: number[] = [];
    for (let i = a; i <= b; i++) r.push(i);
    return r;
  };
  /** As bearGL's outAlpha: the run to KF3 fades the bear out (on the canvas element here). */
  const outAlpha = (t: number) => {
    if (!completing || cur <= cfg.idle) return 1;
    const stepMs = 1000 / cfg.fps;
    if (cur >= cfg.last && lastAt < 0) lastAt = t;
    const ms = cur >= cfg.last ? (cfg.last - cfg.idle - 1) * stepMs + (t - lastAt) : (cur - cfg.idle - 1) * stepMs + clock;
    const x = Math.min(1, Math.max(0, (ms - cfg.outFrom) / (cfg.outTo - cfg.outFrom)));
    return 1 - x * x * (3 - 2 * x);
  };
  /** As bearGL: the eye cell an idle blink frame takes its eye box from, or -1. */
  const eyeOf = (i: number) => (idling && i >= cfg.blink[0] && i < cfg.idle ? cfg.blinkCell + i - cfg.blink[0] : -1);
  const cell = (k: number) => {
    work.clearRect(0, 0, cfg.cellW, cfg.cellH);
    work.drawImage(sprite, (k % cfg.cols) * cfg.cellW, Math.floor(k / cfg.cols) * cfg.cellH, cfg.cellW, cfg.cellH, 0, 0, cfg.cellW, cfg.cellH);
    return work.getImageData(0, 0, cfg.cellW, cfg.cellH);
  };
  const frame = (i: number) => {
    const eye = eyeOf(i);
    const key = eye >= 0 ? 1000 + i : i;
    const hit = frames.get(key);
    if (hit) return hit;
    const img = cell((eye >= 0 ? cfg.idle : i) - cfg.first);
    const d = img.data;
    if (eye >= 0) {
      // As the shader: frame 35, with the eye box ramped in from the eye cell.
      const e = cell(eye).data;
      const [x0, y0, x1, y1] = cfg.eye;
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(cfg.cellH, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(cfg.cellW, Math.ceil(x1)); x++) {
          const w = Math.min(1, Math.max(0, Math.min(x + 0.5 - x0, x1 - x - 0.5, y + 0.5 - y0, y1 - y - 0.5) / cfg.eyeFeather));
          if (w <= 0) continue;
          const p = (y * cfg.cellW + x) * 4;
          for (let c = 0; c < 3; c++) d[p + c] = d[p + c] + (e[p + c] - d[p + c]) * w;
        }
      }
    }
    for (let p = 0; p < d.length; p += 4) {
      const r = d[p];
      const g = d[p + 1];
      const b = d[p + 2];
      const m = r < g ? (r < b ? r : b) : g < b ? g : b;
      const a = 255 - m;
      if (a < 3) {
        d[p] = d[p + 1] = d[p + 2] = d[p + 3] = 0;
        continue;
      }
      const s = 255 / a;
      d[p] = (r - m) * s;
      d[p + 1] = (g - m) * s;
      d[p + 2] = (b - m) * s;
      d[p + 3] = a;
    }
    frames.set(key, img);
    return img;
  };
  const show = (i: number) => {
    ctx.putImageData(frame(i), 0, 0);
    cur = i;
    onFrame(i);
  };
  const step = () => {
    if (queue.length) {
      show(queue.shift()!);
      return;
    }
    if (completing) {
      if (cur < cfg.last) {
        queue = range(cur + 1, cfg.last);
        show(queue.shift()!);
      }
      return;
    }
    blinkIn -= 1000 / cfg.fps;
    if (blinkIn <= 0) {
      idling = true;
      queue = cfg.blink.slice();
      blinkIn = Math.random() < cfg.dbl ? 200 : gap();
      show(queue.shift()!);
    }
  };
  const loop = (t: number) => {
    if (stopped) return;
    if (last < 0) last = t;
    clock += Math.min(100, t - last);
    last = t;
    const stepMs = 1000 / cfg.fps;
    let n = 0;
    while (clock >= stepMs && n < 2) {
      clock -= stepMs;
      step();
      n++;
    }
    if (n === 2) clock = Math.min(clock, stepMs);
    const a = outAlpha(t);
    if (a !== shownA) {
      // (Per frame, without the canvas's 220 ms fade-in transition, which would trail it.)
      if (shownA === 1) ctx.canvas.style.transition = "none";
      shownA = a;
      ctx.canvas.style.opacity = a.toFixed(3);
    }
    requestAnimationFrame(loop);
  };
  show(cfg.first);
  queue = range(cfg.first + 1, cfg.idle);
  requestAnimationFrame(loop);
  return {
    complete() {
      completing = true;
    },
    stop() {
      stopped = true;
    },
  };
}

/* eslint-enable @typescript-eslint/no-explicit-any */

export type BearLoaderOptions = {
  /** URL of the frame sprite (preloaded by the page). */
  sprite: string;
};

export class BearLoader {
  private readonly el: HTMLDivElement;
  private readonly bar: HTMLElement;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly canvas2d: HTMLCanvasElement;
  private readonly releaseStyles: () => void;
  private readonly spriteUrl: string;
  private sprite: HTMLImageElement | null = null;
  private spriteState: "loading" | "ready" | "failed" = "loading";
  private mode: "worker" | "2d" = "2d";
  private workerReady = false;
  private worker: Worker | null = null;
  /** The worker after the loader (alive until the page is hidden); unmount ends it at once. */
  private retired: Worker | null = null;
  private workerUrl = "";
  private player: { complete(): void; stop(): void } | null = null;
  /** The clip's frame on screen. */
  private cur = -1;

  // Progress line.
  private target = 0;
  private shown = 0;
  private pct = -1;

  private raf = 0;
  private last = 0;
  private revealAsked = -1;
  /** Page frames since the scene started (its first frames are the heaviest). */
  private sceneFrames = -1;
  private restAt = -1;
  private drained = 0;
  /** The last page frame intervals (ms), for the display's usual frame. */
  private frames: number[] = [];
  private goAt = -1;
  private outAt = -1;
  private opened = false;
  private onOpen: (() => void) | null = null;
  private onWarm: (() => void) | null = null;
  private disposed = false;
  private torn = false;
  private timers: number[] = [];
  private gone: Promise<void> | null = null;
  private resolveGone: (() => void) | null = null;

  constructor(root: HTMLElement, opts: BearLoaderOptions) {
    this.releaseStyles = injectStyles("bear-loader", BEAR_LOADER_CSS);
    this.spriteUrl = new URL(opts.sprite, location.href).href;
    const el = document.createElement("div");
    el.setAttribute("data-hero-loader", "");
    el.setAttribute("data-no-hold", "");
    el.setAttribute("role", "progressbar");
    el.setAttribute("aria-label", "Loading");
    el.setAttribute("aria-valuemin", "0");
    el.setAttribute("aria-valuemax", "100");
    // Built node by node: Turbopack's minifier dropped part of a concatenated markup string with two canvases in it.
    const node = (tag: string, attr: string, parent: Element) => {
      const n = document.createElement(tag);
      n.setAttribute(attr, "");
      parent.appendChild(n);
      return n;
    };
    node("div", "data-hero-loader-blur", el);
    node("div", "data-hero-loader-veil", el);
    const content = node("div", "data-hero-loader-content", el);
    const bearCanvas = (kind: string) => {
      const c = node("canvas", "data-hero-loader-bear", content) as HTMLCanvasElement;
      c.setAttribute(kind, "");
      c.setAttribute("aria-hidden", "true");
      c.width = CELL_W;
      c.height = CELL_H;
      return c;
    };
    this.glCanvas = bearCanvas("data-gl");
    this.canvas2d = bearCanvas("data-2d");
    const foot = node("div", "data-hero-loader-foot", content);
    node("div", "data-hero-loader-caption", foot).textContent = "Setting the Scene";
    this.bar = node("div", "data-hero-loader-fill", node("div", "data-hero-loader-track", foot));
    this.el = el;
    this.render();
    root.appendChild(el);
    this.layout();
    window.addEventListener("resize", this.layout);
    if (!NO_WORKER && this.startWorker()) {
      this.mode = "worker";
      // The page preloads the sprite as an image; take that response here (no decode) so it is used, and the worker's own
      // fetch of the same URL is served from the HTTP cache.
      const claim = new Image();
      claim.src = this.spriteUrl;
    } else {
      this.glCanvas.remove();
      this.loadImage();
    }
    this.wake();
  }

  /** Loading progress 0..1. The line eases towards it and never moves backwards. */
  setProgress(p: number) {
    if (this.revealAsked >= 0 || this.disposed || !(p > this.target)) return;
    this.target = clamp(p);
    this.wake();
  }

  /**
   * Loading is done. The blur goes on under the still opaque paper (the previous loader's "arm") and `onStart(preroll)` runs:
   * the scene renders its first frames (the heaviest) with its opener posed `preroll` s in and time standing still, then
   * `onWarm` lets it rest. Once the GPU has drained the bear runs on to KF3; one beat later the loader dissolves exactly as the
   * previous one did, and when KF3 is drawn `onOpen` resumes the scene from that same frame (the phase the previous loader
   * gave the opener).
   * Resolves once the loader is gone.
   */
  reveal(onStart?: (preroll: number) => void, onOpen?: () => void, onWarm?: () => void): Promise<void> {
    if (!this.gone) {
      this.gone = new Promise<void>((resolve) => {
        this.resolveGone = resolve;
      });
      this.onOpen = onOpen ?? null;
      this.onWarm = onWarm ?? null;
      if (this.disposed) this.resolveGone?.();
      else {
        this.revealAsked = performance.now();
        this.target = 1;
        this.sceneFrames = 0;
        this.el.setAttribute("data-state", "arm");
        onStart?.(INTRO_PREROLL_S);
        this.wake();
      }
    }
    return this.gone;
  }

  finish(): Promise<void> {
    return this.reveal();
  }

  /** The bear in a worker on an OffscreenCanvas (it loads its own sprite). False if this browser cannot. */
  private startWorker(): boolean {
    const c = this.glCanvas as HTMLCanvasElement & { transferControlToOffscreen?: () => OffscreenCanvas };
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" || !c.transferControlToOffscreen) return false;
    if (typeof createImageBitmap !== "function" || typeof fetch !== "function") return false;
    let worker: Worker;
    let off: OffscreenCanvas;
    try {
      const src = `(${bearWorkerGlue.toString()})(${bearGL.toString()});`;
      this.workerUrl = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      worker = new Worker(this.workerUrl);
      off = c.transferControlToOffscreen();
    } catch {
      if (this.workerUrl) URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = "";
      return false;
    }
    this.worker = worker;
    worker.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === "frame") this.onFrame(m.i, m.t);
      else if (m.type === "ready") {
        this.workerReady = true;
        this.spriteState = "ready";
        this.el.setAttribute("data-gl", "");
      } else if (m.type === "fail" || m.type === "spritefail") {
        if (QA) console.warn("[loader]", m.type, m.msg ?? "");
        this.fallback2D();
      } else if (m.type === "log" && QA) console.warn("[loader]", m.msg);
    };
    worker.onerror = () => this.fallback2D();
    worker.postMessage({ type: "init", canvas: off, cfg: { ...CLIP, spriteW: SPRITE_W, spriteH: SPRITE_H, url: this.spriteUrl } }, [off]);
    return true;
  }

  /** The worker could not draw (no WebGL2, the sprite failed in it): play the bear on the main thread instead. */
  private fallback2D() {
    if (this.mode !== "worker" || this.workerReady || this.torn) return;
    this.mode = "2d";
    this.worker?.terminate();
    this.worker = null;
    this.glCanvas.remove();
    this.loadImage();
    this.wake();
  }

  /** The 2D path's sprite (the page preloads it). */
  private loadImage() {
    const img = new Image();
    this.sprite = img;
    this.spriteState = "loading";
    img.decoding = "async";
    img.onload = () => {
      if (this.disposed || this.torn) return;
      void img
        .decode()
        .catch(() => undefined)
        .then(() => {
          if (this.disposed || this.torn || this.spriteState !== "loading") return;
          this.spriteState = "ready";
          this.start2D();
        });
    };
    img.onerror = () => {
      this.spriteState = "failed";
      this.wake();
    };
    img.src = this.spriteUrl;
  }

  private onFrame = (i: number, t?: number) => {
    this.cur = i;
    if (QA) {
      this.el.dataset.ft = String(Math.round((t ?? performance.timeOrigin + performance.now()) - performance.timeOrigin));
      this.el.dataset.frame = String(i);
    }
    if (i >= LAST && this.outAt >= 0) this.wake();
  };

  private start2D() {
    if (!this.sprite) return;
    const ctx = this.canvas2d.getContext("2d");
    const work = document.createElement("canvas");
    work.width = CELL_W;
    work.height = CELL_H;
    const wctx = work.getContext("2d", { willReadFrequently: true });
    if (!ctx || !wctx) {
      this.spriteState = "failed";
      return;
    }
    this.player = bearPlayer2D(CLIP, ctx, this.sprite, wctx, this.onFrame);
    if (this.goAt >= 0) this.player.complete();
    this.canvas2d.setAttribute("data-ready", "");
  }

  private layout = () => {
    const r = this.el.getBoundingClientRect();
    const w = r.width || window.innerWidth;
    const h = r.height || window.innerHeight;
    // Figma's size at 1440 x 780, scaled with the viewport like the rest of the page (within 0.8x .. 1.4x).
    const s = FIG_SCALE * clamp(Math.min(w / 1440, h / 780), 0.8, 1.4);
    for (const cv of [this.glCanvas, this.canvas2d]) {
      const c = cv.style;
      c.width = `${CELL_W * s}px`;
      c.height = `${CELL_H * s}px`;
      c.left = `${w / 2 + (CROP_X - VIDEO_CX) * s}px`;
      c.top = `${h / 2 + (CROP_Y - VIDEO_CY) * s}px`;
    }
  };

  private wake() {
    if (!this.raf && !this.disposed && !this.torn) this.raf = requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    this.raf = 0;
    if (this.disposed || this.torn) return;
    const measured = this.last > 0;
    const frameMs = measured ? now - this.last : 1000 / 60;
    const dt = Math.min(100, frameMs) / 1000;
    this.last = now;
    if (measured && frameMs > 4) {
      this.frames.push(frameMs);
      if (this.frames.length > FRAME_HISTORY) this.frames.shift();
    }

    // Progress line.
    const gap = this.target - this.shown;
    if (gap > 0) {
      const fast = this.revealAsked >= 0;
      const stepBy = Math.max(gap * (1 - Math.exp(-(fast ? 10 : 4) * dt)), (fast ? 1.2 : 0.03) * dt);
      this.shown = gap - stepBy < 1e-3 ? this.target : this.shown + stepBy;
      this.render();
    }

    if (this.spriteState === "loading" && this.revealAsked >= 0 && now - this.revealAsked > SPRITE_WAIT_MS) {
      // No mark after all: the loader goes on without it.
      this.spriteState = "failed";
      if (this.sprite) this.sprite.src = "";
      this.worker?.postMessage({ type: "stop" });
    }
    const bearless = this.spriteState === "failed";

    // The scene's first frames under the paper, then it rests; then wait until the GPU has drained.
    if (this.sceneFrames >= 0 && this.sceneFrames < SCENE_WARM && ++this.sceneFrames === SCENE_WARM) {
      this.onWarm?.();
      this.onWarm = null;
      this.restAt = now;
      this.drained = 0;
    } else if (this.restAt >= 0 && this.goAt < 0) {
      this.drained = measured && frameMs <= this.drainedLimit() ? this.drained + 1 : 0;
    }
    // Go: the bear holds its pose (a very fast load lets the intro reach it first) and the GPU is free for its run.
    if (this.restAt >= 0 && this.goAt < 0 && (bearless || this.cur >= IDLE)) {
      if (this.drained >= DRAINED_FRAMES || now - this.restAt >= DRAIN_MAX_MS) this.go(now);
    }
    // One beat after the head starts towards KF3 the dissolve starts: KF3 arrives while everything already moves.
    if (this.goAt >= 0 && this.outAt < 0 && now - this.goAt >= BEAR_OUT_BEAT_MS) this.goOut(now);
    // The scene resumes with its opener once KF3 is drawn (the paper is still ~0.93 opaque then).
    if (this.outAt >= 0 && !this.opened && (bearless || this.cur >= LAST || now - this.outAt >= OPEN_MAX_MS)) this.open();

    const busy = gap > 0 || this.spriteState === "loading" || (this.revealAsked >= 0 && !this.opened);
    if (busy) this.wake();
  };

  /** A frame this short means the GPU has drained (see DRAINED_MS). */
  private drainedLimit() {
    if (this.frames.length < 8) return 1.25 * 1000 / 60;
    const sorted = [...this.frames].sort((a, b) => a - b);
    return Math.max(DRAINED_MS, 1.25 * sorted[Math.floor(sorted.length * 0.2)]);
  }

  /** The run to KF3. */
  private go(now: number) {
    this.goAt = now;
    const jump = document.hidden;
    if (this.mode === "worker" && this.worker) this.worker.postMessage({ type: "go", jump });
    else this.player?.complete();
  }

  /** The previous loader's dissolve, value for value. */
  private goOut(now: number) {
    this.outAt = now;
    this.el.setAttribute("data-state", "out");
    this.later(LOADER_DISSOLVE_MS + 80, () => this.teardown());
  }

  /** The scene resumes from the frame the dissolve uncovered (its opener posed at reveal). */
  private open() {
    this.opened = true;
    if (QA) this.el.dataset.preroll = INTRO_PREROLL_S.toFixed(3);
    this.onOpen?.();
    this.onOpen = null;
  }

  private render() {
    this.bar.style.transform = `scaleX(${this.shown.toFixed(4)})`;
    const pct = Math.min(100, Math.floor(this.shown * 100 + 1e-6));
    if (pct === this.pct) return;
    this.pct = pct;
    this.el.setAttribute("aria-valuenow", String(pct));
  }

  private later(ms: number, fn: () => void) {
    this.timers.push(window.setTimeout(fn, ms));
  }

  /**
   * The bear's worker after the loader: it stops drawing now, frees its sprite texture once the opener has settled, and gives
   * up its context (and ends) only when the page is hidden or left, where the page's short wait cannot be seen.
   */
  private retireWorker(worker: Worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.postMessage({ type: "stop" });
    const idle =
      typeof window.requestIdleCallback === "function"
        ? (cb: () => void) => window.requestIdleCallback(cb, { timeout: 2000 })
        : (cb: () => void) => window.setTimeout(cb, 1);
    const trim = window.setTimeout(() => idle(() => worker.postMessage({ type: "trim" })), TRIM_AFTER_MS);
    const end = () => {
      window.clearTimeout(trim);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", end);
      worker.postMessage({ type: "release" });
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") end();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", end);
  }

  private teardown() {
    if (this.torn) return;
    this.torn = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const t of this.timers) window.clearTimeout(t);
    this.timers = [];
    window.removeEventListener("resize", this.layout);
    if (this.sprite) this.sprite.onload = this.sprite.onerror = null;
    this.player?.stop();
    this.player = null;
    if (this.worker) {
      // Unmount: end it now. Natural end: never tear its GL context down while the opener plays (that stalled the page).
      if (this.disposed) this.worker.terminate();
      else {
        this.retireWorker(this.worker);
        this.retired = this.worker;
      }
      this.worker = null;
    }
    if (this.workerUrl) URL.revokeObjectURL(this.workerUrl);
    this.el.remove();
    this.releaseStyles();
    // The opener never waits on a loader that is gone (but a disposed page starts nothing).
    if (!this.disposed && !this.opened) this.open();
    this.onOpen = null;
    this.resolveGone?.();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.teardown();
    this.retired?.terminate();
    this.retired = null;
  }
}
