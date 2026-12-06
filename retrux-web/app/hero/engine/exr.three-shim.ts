/**
 * The few pieces of three that EXRLoader.parse uses, for the standalone EXR worker bundle (scripts/build-exr-worker.mjs maps
 * the bare `three` import to this file): the half-float helpers and constants come from three's own sources, so the values
 * match the main bundle's; the loader base class is never used by parse (no fetch, no manager).
 */
export { DataUtils } from "three/src/extras/DataUtils.js";
export { FloatType, HalfFloatType, LinearFilter, LinearSRGBColorSpace, RedFormat, RGFormat, RGBAFormat } from "three/src/constants.js";
export class DataTextureLoader {
  manager: unknown;
  constructor(manager?: unknown) {
    this.manager = manager;
  }
}
