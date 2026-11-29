import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

/**
 * /dash behind HTTP Basic auth (the browser's own login prompt). Credentials come from DASH_USER / DASH_PASSWORD
 * (Vercel env + .env.local); with either unset /dash stays closed. A successful login also marks the browser as a live tester
 * (cookie hero_live, 30 days): its hero sessions then stream a report every 2 s (app/hero/telemetry.ts). `/dash?live=0` unmarks it.
 */
const hash = (s: string) => createHash("sha256").update(s).digest();

export function proxy(req: NextRequest) {
  const user = process.env.DASH_USER, pass = process.env.DASH_PASSWORD;
  const got = req.headers.get("authorization");
  if (user && pass && got?.startsWith("Basic ")) {
    const decoded = Buffer.from(got.slice(6), "base64").toString();
    if (timingSafeEqual(hash(decoded), hash(`${user}:${pass}`))) {
      const res = NextResponse.next();
      if (req.nextUrl.searchParams.get("live") === "0") res.cookies.delete("hero_live");
      else res.cookies.set({ name: "hero_live", value: "1", path: "/", maxAge: 30 * 86400, sameSite: "lax", secure: req.nextUrl.protocol === "https:" });
      return res;
    }
  }
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Retrux dash", charset="UTF-8"', "Cache-Control": "no-store" },
  });
}

export const config = { matcher: ["/dash", "/dash/:path*"] };
