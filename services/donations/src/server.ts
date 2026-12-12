/**
 * The HTTP API: small, JSON, and read-only but for the link requests.
 *
 *   GET  /status                 the cursor, the pause state, the caps, the rules, totals
 *   GET  /ledger.json[?after=N]  the public ledger (entries after N)
 *   GET  /ledger.csv             the same, as CSV
 *   GET  /account/{boo1…}        an account's total, tier, wallets and sends
 *   GET  /wallet/{0x…}           a Base wallet's account, and what it gave that waits for a link
 *   POST /link/nonce  {account}                  a nonce for one link attempt
 *   POST /link        {message, signature, tx}   link a Base wallet to an account
 *   POST /unlink      {tx}                       end a link by the account's unlink record
 *   POST /x-starter   {account}                  ask for the X starter
 *
 * POSTs are limited per client IP. Bodies are JSON of at most 32 KiB. Every answer to a refused
 * request is `{ "error": code, "message": text }`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { errorText, type Logger } from "./log.js";
import type { Service } from "./service.js";
import { LinkError } from "./siwe.js";

export interface ServerOptions {
  allowOrigins: readonly string[];
  /** The header a trusted proxy puts the client's IP in; without it, the socket's address. */
  clientIpHeader?: string;
  /** POSTs a client IP may make a minute (default 20). */
  postsPerMinute?: number;
}

const MAX_BODY = 32 * 1024;

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new LinkError(400, "too_large", "the request is too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // Said below.
  }
  throw new LinkError(400, "bad_json", "the request must be one JSON object");
}

/** The API over `service`. Call `.listen(port, host)` on what it returns. */
export function apiServer(service: Service, opts: ServerOptions, log: Logger, now: () => number = Date.now): Server {
  const perMinute = opts.postsPerMinute ?? 20;
  const posts = new Map<string, { count: number; from: number }>();
  const limited = (ip: string): boolean => {
    const t = now();
    if (posts.size > 50_000) posts.clear();
    const w = posts.get(ip);
    if (w && t - w.from < 60_000) return ++w.count > perMinute;
    posts.set(ip, { count: 1, from: t });
    return false;
  };

  const send = (res: ServerResponse, status: number, value: unknown, type = "application/json") => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(text);
  };

  return createServer((req, res) => {
    void (async () => {
      const origin = req.headers.origin;
      if (origin && opts.allowOrigins.includes(origin)) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "origin");
        res.setHeader("access-control-allow-headers", "content-type");
        res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      }
      if (req.method === "OPTIONS") return void res.writeHead(204).end();
      const url = new URL(req.url ?? "/", "http://service");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      try {
        if (req.method === "GET") {
          if (path === "/status") return send(res, 200, service.status());
          if (path === "/ledger.json") {
            const after = url.searchParams.get("after") ?? "0";
            if (!/^\d{1,15}$/.test(after)) throw new LinkError(400, "bad_after", "after is an entry number");
            return send(res, 200, service.ledgerJson(Number(after)));
          }
          if (path === "/ledger.csv") return send(res, 200, service.ledgerCsv(), "text/csv");
          const account = path.match(/^\/account\/([^/]{1,100})$/);
          if (account) return send(res, 200, service.account(account[1]));
          const wallet = path.match(/^\/wallet\/([^/]{1,100})$/);
          if (wallet) return send(res, 200, service.wallet(wallet[1]));
          return send(res, 404, { error: "not_found", message: "no such page" });
        }
        if (req.method !== "POST") return send(res, 405, { error: "method", message: "GET or POST" });
        const header = opts.clientIpHeader ? req.headers[opts.clientIpHeader] : undefined;
        const ip = (Array.isArray(header) ? header[0] : header) ?? req.socket.remoteAddress ?? "?";
        if (limited(ip)) throw new LinkError(429, "slow_down", "too many requests: try again in a minute");
        const { links } = service.parts;
        if (path === "/link/nonce") return send(res, 200, await links.nonce((await body(req)).account));
        if (path === "/link") {
          const l = await links.link(await body(req));
          return send(res, 200, { linked: true, base_address: l.baseAddress, account: l.account, tx: l.tx });
        }
        if (path === "/unlink") {
          const l = await links.unlink(await body(req));
          return send(res, 200, { linked: false, base_address: l.baseAddress, account: l.account });
        }
        if (path === "/x-starter") return send(res, 200, await service.xStarter((await body(req)).account));
        return send(res, 404, { error: "not_found", message: "no such page" });
      } catch (e) {
        if (e instanceof LinkError) return send(res, e.status, { error: e.code, message: e.message });
        log.error("request_failed", { path, error: errorText(e) });
        return send(res, 500, { error: "internal", message: "the service couldn't answer: try again" });
      }
    })();
  });
}
