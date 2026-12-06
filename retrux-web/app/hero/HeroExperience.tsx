"use client";

import { useEffect, useRef, useState } from "react";
import { preload } from "react-dom";
import type { HeroEngine } from "./engine/HeroEngine";
import type { SoundEngine } from "./engine/audio/SoundEngine";
import { SOUND_EARLY, discardEarly, prefetchAudio, unlockEarly } from "./engine/audio/early";
import { reportHeroFailure, startHeroTelemetry } from "./telemetry";

/** The loader's frame sprite (engine/ui/BearLoader.ts), fetched with the page so the bear is there at once. */
const LOADER_SPRITE = "/hero/loader/bear.webp?v=709e";

/** What the page needs from a loader: the bear (default) or the previous "R" mark loader (`?loader=r`). */
type PageLoader = {
  setProgress(p: number): void;
  /** Loading is done: onStart(preroll) at once (the scene starts under the loader, its opener posed preroll s in), onWarm
   *  once it has drawn its first frames, onOpen as the scene resumes from there. */
  reveal(onStart?: (preroll: number) => void, onOpen?: () => void, onWarm?: () => void): Promise<void>;
  finish(): Promise<void>;
  dispose(): void;
};

/**
 * Mounts the real-time ice hero behind the Figma overlay. The engine, the UI
 * layer (loader, cursor, text reveal, sound) and the audio are framework-agnostic
 * modules; this component only wires them to the page and cleans up.
 */
export function HeroExperience() {
  preload(LOADER_SPRITE, { as: "image", fetchPriority: "high" });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const loaderRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  // `?lowfps=poster`: governor v3 found the device unable to draw the scene; the poster fades in over the stopped canvas.
  const [unplayable, setUnplayable] = useState(false);
  // Static first-paint cover (server-rendered), dropped once the real loader has mounted.
  const [covered, setCovered] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    const loaderRoot = loaderRef.current;
    if (!canvas || !loaderRoot) return;
    let disposed = false;
    const cleanups: (() => void)[] = [];

    // Sound. User, 19 Nov: every visit, refresh or new tab starts muted (no remembered choice); the Sound button or the first
    // interaction switches it on. Client, 22 Nov: "user pertama kali click dimana pun, click link or not ... or any
    // interaction, itu trigger sound on" (desktop) and "pas press and hold or tap anywhere akan nyalain sound" (touch).
    // Browsers only let audio start from a press, a key or a tap, so hover and scroll cannot.
    // UAT (3-4 Dec): those listeners used to wait for the engine's chunks, so a tap during the bear loader did nothing and the
    // visitor had to find the Sound button. With SOUND_EARLY (default; `?sndearly=0` = the previous path) they are armed at
    // mount: before the SoundEngine exists, the gesture unlocks audio in place (early.ts) and the engine adopts it.
    let sound: SoundEngine | null = null;
    // An explicit toggle choice wins over later holds and first interactions.
    let soundChosen = false;
    // The hero failed (poster, no sound engine, Sound toggle hidden): a later tap must not open audio or fetch the score.
    let noSound = false;
    let syncSound = () => {};
    const turnSoundOn = () => {
      if (noSound) return;
      soundChosen = true;
      if (!sound) {
        unlockEarly();
        return;
      }
      const pending = sound.setEnabled(true);
      syncSound();
      void pending.then(syncSound);
    };
    const isToggle = (t: EventTarget | null) => !!(t as Element | null)?.closest?.("[data-sound-toggle]");
    const armFirstInteraction = () => {
      const onFirstPress = (e: PointerEvent) => {
        // Touch presses are handled on the finger lift below (iOS only starts audio there).
        if (soundChosen || sound?.enabled || e.pointerType === "touch" || isToggle(e.target)) return;
        turnSoundOn();
      };
      const NOT_INTERACTION = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Escape", "Fn"]);
      const onFirstKey = (e: KeyboardEvent) => {
        if (soundChosen || sound?.enabled || e.metaKey || e.ctrlKey || e.altKey || NOT_INTERACTION.has(e.key)) return;
        if (isToggle(e.target)) return;
        turnSoundOn();
      };
      document.addEventListener("pointerdown", onFirstPress, { capture: true, passive: true });
      document.addEventListener("keydown", onFirstKey, { capture: true });
      cleanups.push(() => {
        document.removeEventListener("pointerdown", onFirstPress, { capture: true });
        document.removeEventListener("keydown", onFirstKey, { capture: true });
      });
      // Touch screens: iOS only lets audio start on a finger lift, so the first tap anywhere (or the lift that ends the first
      // press-and-hold) switches sound on inside that gesture; later lifts re-unlock it if iOS suspended it. Taps on links
      // count too (same as desktop, 22 Nov); the Sound toggle handles its own taps; a drag is not a tap.
      // (SOUND_EARLY: armed on every device: touch events only come from touch screens, and some in-app browsers / WebViews
      // report maxTouchPoints 0, which left their visitors with the Sound button as the only way in.)
      if (SOUND_EARLY || (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0)) {
        let tx = 0;
        let ty = 0;
        const onTouchStart = (e: TouchEvent) => {
          const t = e.changedTouches[0];
          if (t) {
            tx = t.clientX;
            ty = t.clientY;
          }
        };
        const onTouchEnd = (e: TouchEvent) => {
          if (isToggle(e.target)) return;
          const t = e.changedTouches[0];
          const moved = t ? Math.hypot(t.clientX - tx, t.clientY - ty) : 0;
          if (!soundChosen && !sound?.enabled) {
            if (moved > 14) return;
            turnSoundOn();
          } else {
            sound?.gesture();
          }
        };
        document.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
        document.addEventListener("touchend", onTouchEnd, { capture: true, passive: true });
        cleanups.push(() => {
          document.removeEventListener("touchstart", onTouchStart, { capture: true });
          document.removeEventListener("touchend", onTouchEnd, { capture: true });
        });
      }
    };
    if (SOUND_EARLY) {
      // (Runs last on unmount: a context a gesture unlocked during the loader that no SoundEngine adopted is closed, and the
      // audio session handed back.)
      cleanups.push(() => {
        if (!sound) discardEarly();
      });
      armFirstInteraction();
    }

    (async () => {
      const rest = Promise.all([
        import("./engine/HeroEngine"),
        import("./engine/ui/Reveal"),
        import("./engine/ui/Cursor"),
        import("./engine/ui/SoundWave"),
        import("./engine/audio/SoundEngine"),
        import("./engine/ui/Ink"),
      ]);
      // Awaited below, after the loader is up; a failure there still throws.
      rest.catch(() => undefined);

      // The loader first (a small chunk): the bear plays while the engine's chunks are still on their way.
      // Client, 30 Nov: the bear loader (Figma 2997:1714 + the logo clip); `?loader=r` = the previous "R" mark loader.
      let loader: PageLoader;
      if (new URLSearchParams(location.search).get("loader") === "r") {
        const { Loader } = await import("./engine/ui/Loader");
        if (disposed) return;
        const old = new Loader(loaderRoot);
        loader = {
          setProgress: (p) => old.setProgress(p),
          reveal: (onStart, onOpen) => {
            onStart?.(0);
            onOpen?.();
            return old.finish();
          },
          finish: () => old.finish(),
          dispose: () => old.dispose(),
        };
      } else {
        const { BearLoader } = await import("./engine/ui/BearLoader");
        if (disposed) return;
        loader = new BearLoader(loaderRoot, { sprite: LOADER_SPRITE });
      }
      cleanups.push(() => loader.dispose());
      setCovered(false);

      const [{ HeroEngine }, { revealHeroText }, { Cursor }, { mountSoundWave }, { SoundEngine }, { InkText }] = await rest;
      if (disposed) return;

      // The copy appears and leaves like ink on rice paper (start, press-and-hold, release).
      const ink = new InkText(() => Array.from(document.querySelectorAll<HTMLElement>("[data-hero-copy]")));
      cleanups.push(() => ink.dispose());
      ink.hideNow();
      // The copy enters with the ink alone ("ada lag or glitch di entrance animation text"): the line split and rise
      // under the ink filter rebuilt the headline mid-animation and doubled the per-frame work. Marked revealed here,
      // so revealHeroText only fades the nav, the logo and Sound in.
      for (const el of document.querySelectorAll<HTMLElement>("[data-hero-copy] [data-reveal]")) el.setAttribute("data-revealed", "");

      // Set once the sound engine exists: the hold callback is wired into the engine before it.
      let holdSound: ((on: boolean) => void) | null = null;

      let engine: HeroEngine;
      // Set when the engine reports the device unplayable (the opener's text waits no longer for it).
      let gaveUp = false;
      try {
        engine = new HeroEngine({
          canvas,
          assetBase: "/hero/",
          onProgress: (p) => loader.setProgress(p),
          // The copy steps back while the sculpture is held (the dollied-in rings reach the headline).
          onHoldChange: (on) => {
            document.documentElement.toggleAttribute("data-hero-hold", on);
            holdSound?.(on);
            if (on) void ink.out();
            else void ink.in(0.05);
          },
          // UAT (3-4 Dec: 3-5 fps on Salza's Legion, a frozen opener on Ariel's Oppo A3x): below ~10 fps even at the lowest
          // render scale. User, 6 Dec, on the poster replacing the live hero mid-visit: "jelek" (a still swapped in under the
          // visitor's eyes). The hero keeps rendering at the emergency floor (the beat telemetry records the frame rate);
          // the fallback is only for a browser that cannot run it at all (no WebGL 2, software renderer), shown from the start.
          // `?lowfps=poster` = the mid-visit poster (stop the loop, fade the poster in).
          onUnplayable: (fps) => {
            if (gaveUp || disposed || new URLSearchParams(location.search).get("lowfps") !== "poster") return;
            gaveUp = true;
            reportHeroFailure(`unplayable ${fps.toFixed(1)} fps`);
            // (halt, not stop: a tab switch or the loader's hand-off would start the loop again under the poster.)
            engine.halt();
            document.documentElement.removeAttribute("data-hero-hold");
            setUnplayable(true);
          },
        });
      } catch (err) {
        console.error(err);
        reportHeroFailure(err);
        // No WebGL 2 (the poster): the sound engine is never wired, so the Sound toggle would be a dead control.
        document.querySelector<HTMLElement>("[data-sound-toggle]")?.setAttribute("hidden", "");
        noSound = true;
        discardEarly();
        setFailed(true);
        await loader.finish();
        await Promise.all([revealHeroText(document), ink.in()]);
        return;
      }
      cleanups.push(() => engine.dispose());
      cleanups.push(startHeroTelemetry(engine, canvas));
      // The opening move waits for the loader to open (set before anything can start the render loop).
      engine.holdIntro();

      const cursor = new Cursor(() => engine.state);
      cleanups.push(() => cursor.dispose());

      // iOS Safari / Android: a long press is the hero's press-and-hold, never a text selection or a context menu
      // (globals.css also turns selection and the callout off; this covers older WebKit).
      const noSelect = (e: Event) => e.preventDefault();
      document.addEventListener("selectstart", noSelect);
      canvas.addEventListener("contextmenu", noSelect);
      cleanups.push(() => {
        document.removeEventListener("selectstart", noSelect);
        canvas.removeEventListener("contextmenu", noSelect);
      });

      const snd = new SoundEngine(() => engine.state);
      sound = snd;
      cleanups.push(() => snd.dispose());
      const toggle = document.querySelector<HTMLButtonElement>("[data-sound-toggle]");
      const waveHost = document.querySelector<HTMLElement>("[data-sound-wave]");
      const wave = waveHost ? mountSoundWave(waveHost) : null;
      if (wave) cleanups.push(() => wave.dispose());
      // `enabled` stays false when Web Audio is missing, so the UI follows the engine, not the click.
      syncSound = () => {
        wave?.setPlaying(snd.enabled);
        toggle?.setAttribute("aria-pressed", String(snd.enabled));
      };
      // A first interaction during the loader already chose sound: switch it on now, on the context that gesture unlocked.
      if (soundChosen && !snd.enabled) {
        const pending = snd.setEnabled(true);
        syncSound();
        void pending.then(syncSound);
      }
      // The press primes the context inside its gesture (silent), so the hold can fade the sound in (the hold path stays as a
      // fallback to the first interaction).
      const onPrime = (e: PointerEvent) => {
        if (!soundChosen && !snd.enabled && e.isPrimary) snd.prime();
      };
      canvas.addEventListener("pointerdown", onPrime, { passive: true });
      cleanups.push(() => canvas.removeEventListener("pointerdown", onPrime));
      holdSound = (on) => {
        if (!on || soundChosen || snd.enabled) return;
        turnSoundOn();
      };
      const onToggle = async () => {
        soundChosen = true;
        // setEnabled has to run inside the gesture, before any await.
        const pending = snd.setEnabled(!snd.enabled);
        syncSound();
        await pending;
        syncSound();
      };
      toggle?.addEventListener("click", onToggle);
      cleanups.push(() => toggle?.removeEventListener("click", onToggle));
      if (!SOUND_EARLY) armFirstInteraction();
      // UI ticks on links and buttons.
      const TICK_SEL = "a, button";
      const onOver = (e: PointerEvent) => {
        const el = (e.target as Element | null)?.closest?.(TICK_SEL);
        if (el && !el.contains(e.relatedTarget as Node | null)) snd.tick("hover");
      };
      const onClick = (e: MouseEvent) => {
        if ((e.target as Element | null)?.closest?.(TICK_SEL)) snd.tick("click");
      };
      document.addEventListener("pointerover", onOver);
      document.addEventListener("click", onClick);
      cleanups.push(() => {
        document.removeEventListener("pointerover", onOver);
        document.removeEventListener("click", onClick);
      });

      // `?hud=1`: a small diagnostics line for device tests (GPU, tier, render scale, fps, audio), screenshot-friendly; it also
      // exposes the engine as `__hero` for headless QA. Nothing of it exists without the parameter.
      if (new URLSearchParams(location.search).get("hud") === "1") {
        (window as unknown as { __hero?: unknown }).__hero = { engine, sound: snd };
        const hud = document.createElement("div");
        hud.setAttribute("aria-hidden", "true");
        hud.style.cssText =
          "position:fixed;left:8px;top:8px;z-index:60;max-width:calc(100vw - 16px);padding:6px 8px;border-radius:6px;background:rgba(0,0,0,.62);color:#fff;font:11px/1.35 ui-monospace,Menlo,monospace;white-space:pre-wrap;pointer-events:none";
        document.body.appendChild(hud);
        const timer = window.setInterval(() => {
          hud.textContent = `${engine.gpu}\n${engine.diag}\nfps ${engine.state.fps.toFixed(1)}  intro ${engine.state.intro.toFixed(2)}\nsound ${snd.diag}`;
        }, 500);
        cleanups.push(() => {
          window.clearInterval(timer);
          hud.remove();
        });
      }

      let raf = 0;
      let last = performance.now();
      const tick = (now: number) => {
        snd.update(Math.min(0.1, (now - last) / 1000));
        last = now;
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      cleanups.push(() => cancelAnimationFrame(raf));

      try {
        await engine.load();
        if (disposed) return;
        // The hero's assets are in: fetch the score now (low priority), so the first "sound on" plays at once.
        // (Not on Save-Data or 2G: there it waits for the first "sound on".)
        if (SOUND_EARLY) prefetchAudio(true);
        // `?ldwait=6`: keep the loader 6 s longer (review the idle blink loop on a fast connection).
        const extra = Number(new URLSearchParams(location.search).get("ldwait")) * 1000;
        if (extra > 0) await new Promise((r) => setTimeout(r, Math.min(extra, 30000)));
        if (disposed) return;
        // The scene starts rendering under the loader (opening move held); the bear runs on to KF3 and the loader goes out
        // with it (the ice cracks from the bear's eye and breaks into the scene); the opener starts as the plates break.
        // The scene's first frames (the heaviest) run under the paper with its opener posed `preroll` s in (the phase the
        // previous loader gave it) and time standing still, then it rests so the bear's run to KF3 has the GPU, and resumes
        // from that same frame when KF3 is drawn.
        let openedAt = -1;
        const loaderGone = loader.reveal(
          (preroll) => {
            engine.holdTime(true);
            engine.releaseIntro(preroll);
            engine.start();
          },
          () => {
            engine.holdTime(false);
            engine.start();
            openedAt = performance.now();
          },
          () => engine.stop(),
        );
        // User, 19 Nov: the text appears as the camera's entrance move settles, never with it ("jangan barengan"),
        // then "agak lebih awal dikit": it starts at 90 % of the eased move (~0.35 s before the end, the camera is
        // nearly still there). The loader dissolves first (12 s safety cap).
        // Phones / tablets ("di mobile kemunculannya kelamaan, majuin sedikit dari desktop"): at 72 % of the move.
        const mobile = typeof matchMedia === "function" && matchMedia("(max-width: 767px), (pointer: coarse)").matches;
        const introAt = mobile ? 0.72 : 0.9;
        // Safety caps on visible time only (rAF does not run in a hidden tab; each step counts at most 100 ms): 12 s from the
        // opener's start, 30 s overall.
        const introDone = new Promise<void>((resolve) => {
          let last = performance.now();
          let seen = 0;
          let seenOpen = 0;
          const poll = () => {
            const now = performance.now();
            const step = Math.min(100, now - last);
            last = now;
            seen += step;
            if (openedAt >= 0) seenOpen += step;
            if (disposed || gaveUp || engine.state.intro >= introAt || seenOpen > 12000 || seen > 30000) resolve();
            else requestAnimationFrame(poll);
          };
          poll();
        });
        await Promise.all([loaderGone, introDone]);
        if (disposed) return;
        await Promise.all([revealHeroText(document, { delay: 0.05 }), ink.in(0.05)]);
      } catch (err) {
        console.error(err);
        if (!disposed) {
          setFailed(true);
          await loader.finish();
          await Promise.all([revealHeroText(document), ink.in()]);
        }
      }
    })();

    return () => {
      disposed = true;
      document.documentElement.removeAttribute("data-hero-hold");
      for (const c of cleanups.reverse()) c();
    };
  }, []);

  return (
    <>
      <canvas
        ref={canvasRef}
        data-hero-canvas
        tabIndex={0}
        aria-label="Ice sculpture above an arctic lake. Press and hold to look closer."
        className="fixed inset-0 z-0 block h-dvh w-screen outline-none"
        style={{ touchAction: "none", visibility: failed ? "hidden" : "visible" }}
      />
      {failed && (
        // Still poster when WebGL 2 is unavailable (not a video: a single frame of the scene).
        // eslint-disable-next-line @next/next/no-img-element
        <img src="/hero/poster.webp" alt="" aria-hidden className="fixed inset-0 z-0 h-dvh w-screen object-cover" />
      )}
      {unplayable && !failed && (
        // `?lowfps=poster` only: the same poster over the stopped canvas (governor v3, onUnplayable), faded in.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src="/hero/poster.webp"
          alt=""
          aria-hidden
          className="pointer-events-none fixed inset-0 z-0 h-dvh w-screen object-cover"
          style={{ animation: "hero-poster-in 0.8s ease-out both" }}
        />
      )}
      {covered && (
        // The loader's paper, caption and empty line (BEAR_LOADER_CSS), so the switch to the real loader is invisible.
        <div
          aria-hidden
          className="pointer-events-none fixed inset-0 z-[49]"
          style={{ background: "linear-gradient(180deg, #dcecfd 0%, #ffffff 100%)" }}
        >
          <div
            style={{
              position: "absolute",
              left: "50%",
              bottom: "calc(clamp(32px, 3.889vw, 72px) + env(safe-area-inset-bottom, 0px))",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "clamp(12px, 1.111vw, 20px)",
              transform: "translateX(-50%)",
            }}
          >
            <div style={{ fontSize: "clamp(11px, 0.8333vw, 15px)", fontWeight: 400, lineHeight: 1, color: "#787ea0", whiteSpace: "nowrap" }}>
              Setting the Scene
            </div>
            <div style={{ width: "clamp(140px, 11.667vw, 220px)", height: 1, background: "#dde4ff" }} />
          </div>
        </div>
      )}
      <div ref={loaderRef} className="pointer-events-none fixed inset-0 z-50" />
    </>
  );
}
