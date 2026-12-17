import { NextResponse, type NextRequest } from "next/server";
import { RPC_COOKIE, SITE } from "./lib/config";
import { contentSecurityPolicy, customOrigin, isEmbedPath } from "./lib/csp";

/** The project site's pages: the landing page, its legal pages, how to link an X account, and the chain directory. */
const SITE_PATHS = new Set(["/", "/terms", "/privacy", "/x", "/x/", "/chains", "/chains/"]);

/**
 * A fresh CSP nonce per request. Next.js reads it from the request's CSP header and puts it on
 * every script it renders; the same policy goes out on the response.
 */
export function proxy(request: NextRequest) {
  // The project site is the landing page, its legal pages, /x and /chains. The wallet's other routes
  // aren't for this origin, so they go home.
  if (SITE && !SITE_PATHS.has(request.nextUrl.pathname)) return NextResponse.redirect(new URL("/", request.url), 307);
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const csp = contentSecurityPolicy(nonce, {
    custom: SITE ? null : customOrigin(request.cookies.get(RPC_COOKIE)?.value),
    dev: process.env.NODE_ENV === "development",
    // The blackjack spectator view is the one page X may frame (lib/csp.ts).
    embed: !SITE && isEmbedPath(request.nextUrl.pathname),
  });
  const headers = new Headers(request.headers);
  headers.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: static assets don't run in a document, and prefetches carry no scripts.
      source: "/((?!_next/static|_next/image|favicon.ico|icon.svg|share/|brand/).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
