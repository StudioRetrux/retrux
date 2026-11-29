import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

/**
 * /dash behind HTTP Basic auth (the browser's own login prompt). Credentials come from DASH_USER / DASH_PASSWORD
 * (Vercel env + .env.local); with either unset /dash stays closed.
 */
const hash = (s: string) => createHash("sha256").update(s).digest();

export function proxy(req: NextRequest) {
  const user = process.env.DASH_USER, pass = process.env.DASH_PASSWORD;
  const got = req.headers.get("authorization");
  if (user && pass && got?.startsWith("Basic ")) {
    const decoded = Buffer.from(got.slice(6), "base64").toString();
    if (timingSafeEqual(hash(decoded), hash(`${user}:${pass}`))) return NextResponse.next();
  }
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Retrux dash", charset="UTF-8"', "Cache-Control": "no-store" },
  });
}

export const config = { matcher: ["/dash", "/dash/:path*"] };
