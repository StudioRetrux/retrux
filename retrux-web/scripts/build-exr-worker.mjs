// Builds public/hero/exr-worker.js: the EXR decoder worker (app/hero/engine/exr.worker.ts) as one standalone script.
// Turbopack (Next 16.2) emits `new Worker(new URL(..., import.meta.url))` as a raw asset instead of a bundle, so the worker is
// bundled here, with three's bare import mapped to a small shim (exr.three-shim.ts). Re-run after upgrading three:
//   node scripts/build-exr-worker.mjs
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shim = path.join(root, "app/hero/engine/exr.three-shim.ts");
const r = await build({
  entryPoints: [path.join(root, "app/hero/engine/exr.worker.ts")],
  outfile: path.join(root, "public/hero/exr-worker.js"),
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2020", "safari15"],
  legalComments: "eof",
  metafile: true,
  plugins: [{ name: "three-shim", setup: (b) => b.onResolve({ filter: /^three$/ }, () => ({ path: shim })) }],
});
const out = Object.entries(r.metafile.outputs)[0];
console.log(`${path.relative(root, path.resolve(root, out[0]))}: ${(out[1].bytes / 1024).toFixed(1)} KB`);
