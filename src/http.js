#!/usr/bin/env node
// Remote MCP endpoint of the MedCE Hub server: Streamable HTTP, stateless (every POST gets a fresh server; the tools are
// read-only and the data cache is shared), JSON responses, no authentication (public data).
//   POST /mcp      MCP JSON-RPC
//   GET  /mcp      405 (no server-initiated stream in stateless mode, as the transport spec allows)
//   GET  /healthz  liveness, no upstream call
// Settings (environment): PORT (8787), HOST (127.0.0.1), MCP_TRUST_PROXY=1 to take the client address from X-Real-IP set by
// the local reverse proxy, RATE_LIMIT_PER_MIN (60), RATE_LIMIT_RELAXED_PER_MIN (600) for RELAXED_CIDRS (Anthropic outbound
// ranges by default: every Claude user arrives from them), MAX_BODY_BYTES (65536), MAX_INFLIGHT (32),
// MEDCEHUB_CACHE_TTL_SECONDS (600 here).
import http from "node:http";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createMcpServer, setCacheTtl, VERSION } from "./tools.js";

const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
// https://platform.claude.com/docs/en/api/ip-addresses (outbound: connectors)
const ANTHROPIC_OUTBOUND = "160.79.104.0/21,153.61.208.0/20";

function ip4(s) {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s || "");
  return m ? ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0 : null;
}
function parseCidrs(list) {
  return list.split(",").map((c) => c.trim()).filter(Boolean).map((c) => {
    const [addr, bits] = c.split("/");
    const n = Number(bits ?? 32);
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    return { net: (ip4(addr) & mask) >>> 0, mask };
  });
}
const inCidrs = (ip, cidrs) => {
  const v = ip4(ip);
  return v !== null && cidrs.some((c) => ((v & c.mask) >>> 0) === c.net);
};

/** Fixed one-minute windows per client address. */
function rateLimiter(perMin, relaxedPerMin, relaxed) {
  const hits = new Map();
  let windowStart = Date.now();
  return (ip) => {
    const now = Date.now();
    if (now - windowStart >= 60000) {
      hits.clear();
      windowStart = now;
    }
    const n = (hits.get(ip) || 0) + 1;
    hits.set(ip, n);
    const limit = inCidrs(ip, relaxed) ? relaxedPerMin : perMin;
    return n <= limit ? 0 : Math.ceil((windowStart + 60000 - now) / 1000);
  };
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};
const BASE_HEADERS = { "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex", "Cache-Control": "no-store", ...CORS };

function send(res, status, body, extra = {}) {
  if (res.headersSent) return;
  const json = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", ...extra });
  res.end(json);
}
const rpcError = (code, message) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > max) return resolve({ tooLarge: true });
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        resolve({ tooLarge: true });
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve({ tooLarge: false, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", reject);
  });
}

/** Starts the HTTP server; resolves with { server, port, close }. Options override the environment (used by tests). */
export async function startHttpServer(opts = {}) {
  const port = Number(opts.port ?? env("PORT", 8787));
  const host = opts.host ?? env("HOST", "127.0.0.1");
  const trustProxy = (opts.trustProxy ?? env("MCP_TRUST_PROXY", "0")) === "1";
  const maxBody = Number(opts.maxBodyBytes ?? env("MAX_BODY_BYTES", 65536));
  const maxInflight = Number(opts.maxInflight ?? env("MAX_INFLIGHT", 32));
  const limited = rateLimiter(
    Number(opts.ratePerMin ?? env("RATE_LIMIT_PER_MIN", 60)),
    Number(opts.relaxedPerMin ?? env("RATE_LIMIT_RELAXED_PER_MIN", 600)),
    parseCidrs(opts.relaxedCidrs ?? env("RELAXED_CIDRS", ANTHROPIC_OUTBOUND)),
  );
  setCacheTtl(opts.cacheTtlSeconds ?? env("MEDCEHUB_CACHE_TTL_SECONDS", 600));
  const quiet = opts.quiet ?? false;
  let inflight = 0;

  const clientIp = (req) => {
    const peer = req.socket.remoteAddress || "";
    const fromProxy = trustProxy && (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1");
    return (fromProxy && String(req.headers["x-real-ip"] || "").trim()) || peer;
  };

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    // No client addresses or bodies in the log (privacy): method, path, status, time.
    res.on("finish", () => quiet || console.log(`${req.method} ${req.url.split("?")[0]} ${res.statusCode} ${Date.now() - started}ms`));
    const path = req.url.split("?")[0];
    try {
      if (req.method === "OPTIONS") return send(res, 204, "");
      if (path === "/healthz") return send(res, 200, { ok: true, version: VERSION });
      if (path === "/" && req.method === "GET") {
        return send(res, 200, "MedCE Hub MCP server (Streamable HTTP). Endpoint: /mcp. Docs: https://api.medcehub.com/\n");
      }
      if (path !== "/mcp") return send(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
      if (req.method !== "POST") return send(res, 405, rpcError(-32000, "Method not allowed. Send MCP JSON-RPC messages with POST."), { Allow: "POST, OPTIONS" });

      const wait = limited(clientIp(req));
      if (wait) return send(res, 429, rpcError(-32000, `Too many requests. Try again in ${wait} s.`), { "Retry-After": String(wait) });
      if (inflight >= maxInflight) return send(res, 503, rpcError(-32000, "Server busy. Try again in a few seconds."), { "Retry-After": "5" });

      const body = await readBody(req, maxBody);
      if (body.tooLarge) return send(res, 413, rpcError(-32000, `Request body over ${maxBody} bytes.`));
      let parsed;
      try {
        parsed = JSON.parse(body.text);
      } catch {
        return send(res, 400, rpcError(-32700, "Parse error: the body is not valid JSON."));
      }

      inflight++;
      const mcp = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        inflight--;
        transport.close();
        mcp.close();
      });
      for (const [k, v] of Object.entries({ ...CORS, "X-Robots-Tag": "noindex" })) res.setHeader(k, v);
      await mcp.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch (e) {
      console.error("request failed:", e?.message || e);
      send(res, 500, rpcError(-32603, "Internal error while handling the request."));
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const actual = server.address().port;
  const close = () => new Promise((resolve) => { server.close(() => resolve()); server.closeIdleConnections?.(); });
  return { server, port: actual, close };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { port, close } = await startHttpServer();
  console.log(`MedCE Hub MCP ${VERSION} listening on ${env("HOST", "127.0.0.1")}:${port}/mcp`);
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => close().then(() => process.exit(0)));
}
