/**
 * Decodes the hero's EXR files off the main thread (UAT 3-4 Dec #10: the bear loader stuttered in Safari while the scene loaded;
 * EXRLoader's PIZ / ZIP decompression and half-float conversion of the 1.3 MB panorama and the sky maps were ~0.35 s of main-thread
 * long tasks at 4x CPU in Chrome). Same parser and settings as the main-thread path (assets.ts `parseExr`); the pixels come back
 * as a transferred buffer.
 */
import { HalfFloatType } from "three";
import { EXRLoader } from "three/examples/jsm/loaders/EXRLoader.js";

type Request = { id: number; buf: ArrayBuffer };

self.onmessage = (e: MessageEvent<Request>) => {
  const { id, buf } = e.data;
  try {
    const d = new EXRLoader().setDataType(HalfFloatType).parse(buf) as unknown as {
      width: number;
      height: number;
      data: Uint16Array;
      format: number;
      type: number;
    };
    const out = { id, ok: true, width: d.width, height: d.height, data: d.data, format: d.format, type: d.type };
    (self as unknown as Worker).postMessage(out, [d.data.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, ok: false, error: String(err) });
  }
};
