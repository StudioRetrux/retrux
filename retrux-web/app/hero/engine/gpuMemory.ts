/**
 * Estimate of the GPU memory the hero allocates (textures + renderbuffers, MSAA and mips included), by wrapping the
 * WebGL2 allocation calls on one context. The driver adds its own overhead and the canvas's default framebuffer is not
 * counted, so read it as a lower bound. Install before anything is uploaded. The
 * wrappers only run on allocation / bind calls (a map write each), so it stays on in production.
 */
const BPP: Record<number, number> = {
  0x881a: 8, 0x8814: 16, 0x822d: 2, 0x822e: 4, 0x822f: 4, 0x8230: 8, 0x8229: 1, 0x822b: 2, 0x8058: 4, 0x8c43: 4, 0x8051: 3,
  0x881b: 6, 0x8815: 12, 0x88f0: 4, 0x81a6: 4, 0x8cac: 4, 0x81a5: 2, 0x8cad: 8, 0x8c3a: 4, 0x1908: 4, 0x1907: 3, 0x1903: 1,
};
const HALF_FLOAT = 0x140b, FLOAT = 0x1406, CUBE = 0x8513;

export type GpuMemory = { bytes: number; peak: number };

export function trackGpuMemory(gl: WebGL2RenderingContext): GpuMemory {
  const st: GpuMemory = { bytes: 0, peak: 0 };
  const sizes = new Map<object, number>();
  const bound = new Map<string, object | null>();
  const mipped = new WeakSet<object>();
  let unit = 0;
  let rb: WebGLRenderbuffer | null = null;
  const set = (obj: object | null | undefined, b: number) => {
    if (!obj) return;
    st.bytes += b - (sizes.get(obj) ?? 0);
    sizes.set(obj, b);
    st.peak = Math.max(st.peak, st.bytes);
  };
  // Unsized RGBA / RGB take their size from the type.
  const bpp = (fmt: number, type?: number) =>
    (BPP[fmt] ?? 4) * ((fmt === 0x1908 || fmt === 0x1907) && type === HALF_FLOAT ? 2 : (fmt === 0x1908 || fmt === 0x1907) && type === FLOAT ? 4 : 1);
  const tex = (t: number) => bound.get(unit + ":" + (t > CUBE && t <= CUBE + 6 ? CUBE : t));
  const wrap = <K extends keyof WebGL2RenderingContext>(name: K, f: (...a: any[]) => void) => {
    const orig = gl[name] as unknown as (...a: unknown[]) => unknown;
    (gl as any)[name] = function (this: unknown, ...a: unknown[]) {
      f(...a);
      return orig.apply(gl, a);
    };
  };
  wrap("activeTexture", (u: number) => (unit = u));
  wrap("bindTexture", (t: number, x: WebGLTexture | null) => bound.set(unit + ":" + t, x));
  wrap("bindRenderbuffer", (_t: number, r: WebGLRenderbuffer | null) => (rb = r));
  wrap("texStorage2D", (t: number, levels: number, fmt: number, w: number, h: number) => {
    let b = 0;
    for (let i = 0; i < levels; i++, w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) b += w * h * bpp(fmt);
    set(tex(t), b * (t === CUBE ? 6 : 1));
  });
  wrap("texStorage3D", (t: number, levels: number, fmt: number, w: number, h: number, d: number) => set(tex(t), w * h * d * bpp(fmt) * (levels > 1 ? 1.33 : 1)));
  wrap("texImage2D", (t: number, level: number, fmt: number, ...r: any[]) => {
    if (level !== 0) return;
    const faces = t > CUBE && t <= CUBE + 6 ? 6 : 1;
    // (target, level, internalformat, w, h, border, format, type, ...) or (target, level, internalformat, format, type, source)
    const [w, h, type] = r.length >= 6 ? [r[0], r[1], r[4]] : [r[2]?.width ?? r[2]?.videoWidth ?? 0, r[2]?.height ?? r[2]?.videoHeight ?? 0, r[1]];
    mipped.delete(tex(t)!);
    set(tex(t), w * h * bpp(fmt, type) * faces);
  });
  // Render targets regenerate their mips every frame: count the chain once per allocation.
  wrap("generateMipmap", (t: number) => {
    const x = tex(t);
    if (x && !mipped.has(x)) mipped.add(x), set(x, (sizes.get(x) ?? 0) * 1.33);
  });
  wrap("renderbufferStorage", (_t: number, fmt: number, w: number, h: number) => set(rb, w * h * bpp(fmt)));
  wrap("renderbufferStorageMultisample", (_t: number, s: number, fmt: number, w: number, h: number) => set(rb, w * h * bpp(fmt) * Math.max(1, s)));
  wrap("deleteTexture", (x: WebGLTexture | null) => set(x, 0));
  wrap("deleteRenderbuffer", (x: WebGLRenderbuffer | null) => set(x, 0));
  return st;
}

/**
 * GPU time per frame from EXT_disjoint_timer_query_webgl2 (Chrome desktop exposes it; Safari / Firefox / most phones do not:
 * then `supported` is false and nothing is recorded). Results arrive a few frames late; disjoint (invalid) results are dropped.
 */
export class GpuTimer {
  private ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private pending: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;
  constructor(private gl: WebGL2RenderingContext, private onResult: (ms: number) => void) {
    this.ext = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  }
  get supported() {
    return !!this.ext;
  }
  begin() {
    if (!this.ext || this.pending.length > 4) return; // the GPU is far behind: skip a sample rather than queue more
    this.active = this.gl.createQuery();
    if (this.active) this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.active);
  }
  end() {
    const { gl, ext } = this;
    if (!ext) return;
    if (this.active) {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      this.pending.push(this.active);
      this.active = null;
    }
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    while (this.pending.length && gl.getQueryParameter(this.pending[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = this.pending.shift()!;
      if (!disjoint) this.onResult(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(q);
    }
  }
}
