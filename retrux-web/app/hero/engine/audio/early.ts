/**
 * The audio pieces the page needs before the SoundEngine chunk has loaded (UAT, 3-4 Dec): a first tap or click during the bear
 * loader was lost, because the "first interaction turns sound on" listeners only existed once the engine had loaded; on iOS the
 * first enable also ran under the default ("ambient") audio session, which the silent switch mutes, and the 1.5 MB score was
 * only fetched after that tap, so the first seconds of "sound on" were silent ("perlu klik ulang bagian soundnya").
 *
 * This module is tiny and loads with the page. Inside the first gesture it sets the playback session, creates the AudioContext
 * and starts a one-sample silent buffer (the iOS unlock), and starts fetching the score; SoundEngine adopts that context and
 * those bytes when it is built. `?sndearly=0` restores the previous path exactly (listeners after load, fetch on first enable).
 */

export const SOUND_EARLY = typeof location === "undefined" || new URLSearchParams(location.search).get("sndearly") !== "0";

/** Score and one-shots in public/hero/audio. `?music=alt` plays the second v2 candidate (A/B). */
export function audioFiles(): string[] {
  const alt = typeof location !== "undefined" && new URLSearchParams(location.search).get("music") === "alt";
  return [alt ? "ambient_alt" : "ambient", "freeze", "unfreeze"];
}

let early: AudioContext | null = null;
const bytes = new Map<string, Promise<ArrayBuffer | null>>();

/** AudioContext, or webkitAudioContext on old Safari; null without Web Audio. */
export function createAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor({ latencyHint: "balanced" });
  } catch {
    try {
      return new Ctor();
    } catch {
      return null;
    }
  }
}

/**
 * iOS / Safari 16.4+: "playback" makes the page a media player, so the score plays like a video would, the silent switch
 * included; "auto" hands the session back. It has to be set before the context starts inside the gesture: set after (as the
 * first enable did), the session was already active as "ambient" and stayed muted until the next toggle. No-op elsewhere.
 */
export function setPlaybackSession(on: boolean) {
  try {
    const s = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (s && typeof s.type === "string" && s.type !== (on ? "playback" : "auto")) s.type = on ? "playback" : "auto";
  } catch {
    // Not supported.
  }
}

/** Resumes the context and starts a one-sample silent buffer in it (call inside a gesture). Returns false if it threw. */
export function kickContext(ctx: AudioContext): boolean {
  try {
    if (ctx.state !== "running" && ctx.state !== "closed") void ctx.resume().catch(() => undefined);
    const src = ctx.createBufferSource();
    src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    src.connect(ctx.destination);
    src.start(0);
    return true;
  } catch {
    return false;
  }
}

/** The score's bytes, fetched once (low priority) and shared with SoundEngine; null on any failure. */
export function fetchAudio(name: string): Promise<ArrayBuffer | null> {
  let p = bytes.get(name);
  if (!p) {
    const init: RequestInit & { priority?: string } = { priority: "low" };
    p = fetch(`/hero/audio/${name}.mp3`, init).then(
      (r) => (r.ok ? r.arrayBuffer() : null),
      () => null,
    );
    // A failed fetch may be retried by the next caller.
    p.then((b) => {
      if (!b) bytes.delete(name);
    });
    bytes.set(name, p);
  }
  return p;
}

/**
 * Starts fetching every audio file (idempotent). `ahead`: a prefetch before any "sound on" (after the hero's assets): skipped
 * when the visitor asked to save data or the connection is 2G, where ~1.6 MB a muted visitor may never play costs too much.
 */
export function prefetchAudio(ahead = false) {
  if (typeof window === "undefined") return;
  if (ahead) {
    const c = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (c?.saveData || /(^|-)2g$/.test(c?.effectiveType ?? "")) return;
  }
  for (const name of audioFiles()) void fetchAudio(name);
}

/**
 * Call synchronously inside the first gesture while SoundEngine is not built yet: playback session, context, silent-buffer
 * unlock, prefetch. SoundEngine takes the context with takeEarlyContext().
 */
export function unlockEarly() {
  setPlaybackSession(true);
  if (!early || early.state === "closed") early = createAudioContext();
  if (early) kickContext(early);
  prefetchAudio();
}

/** Hands the early context over (once), or null if there is none. */
export function takeEarlyContext(): AudioContext | null {
  const ctx = early && early.state !== "closed" ? early : null;
  early = null;
  return ctx;
}

/** The hero failed (poster, no sound engine): close an early context and hand the audio session back. */
export function discardEarly() {
  const ctx = takeEarlyContext();
  if (ctx) {
    try {
      void ctx.close().catch(() => undefined);
    } catch {
      // Legacy contexts go away with the page.
    }
  }
  setPlaybackSession(false);
}
