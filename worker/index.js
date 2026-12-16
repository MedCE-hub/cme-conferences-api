// Cloudflare Worker entry of the MedCE Hub MCP server: the same tools as the stdio and Node HTTP entries, served as
// Streamable HTTP, stateless (every POST gets a fresh server), JSON responses, no authentication (public read-only data).
//   POST /mcp      MCP JSON-RPC
//   GET  /mcp      405 (no server-initiated stream in stateless mode, as the transport spec allows)
//   GET  /healthz  liveness, no upstream call
// Upstream JSON comes from the static API (api.medcehub.com) through the Cloudflare cache and an in-memory copy per isolate.
// Rate limits use the Workers rate limiting bindings RATE_LIMITER and RATE_LIMITER_RELAXED (wrangler.toml); without the
// bindings no limit is applied. Settings (vars): MAX_BODY_BYTES, UPSTREAM_CACHE_SECONDS, RELAXED_CIDRS.
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer as createMcpServer, setCacheTtl, setUpstreamOptions, VERSION } from "../src/tools.js";
import { HOSTED_CLIENT_RANGES, inCidrs, parseCidrs } from "../src/cidr.js";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};
const BASE_HEADERS = { "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex", "Cache-Control": "no-store", ...CORS };

const send = (status, body, extra = {}) =>
  new Response(status === 204 ? null : typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", ...extra },
  });
const rpcError = (code, message) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

let configured = null;
function configure(env) {
  if (configured) return configured;
  const cacheSeconds = Number(env.UPSTREAM_CACHE_SECONDS || 600);
  setCacheTtl(cacheSeconds);
  setUpstreamOptions({ fetchInit: cacheSeconds > 0 ? { cf: { cacheTtl: cacheSeconds, cacheEverything: true } } : {}, shareInflight: false, base: env.MEDCEHUB_API_BASE });
  configured = {
    maxBody: Number(env.MAX_BODY_BYTES || 65536),
    relaxed: parseCidrs(env.RELAXED_CIDRS ?? HOSTED_CLIENT_RANGES),
  };
  return configured;
}

/** Seconds to wait when the address is over its limit, 0 when the request may go on. */
async function limited(env, cfg, ip) {
  const binding = inCidrs(ip, cfg.relaxed) ? env.RATE_LIMITER_RELAXED : env.RATE_LIMITER;
  if (!binding || !ip) return 0;
  const { success } = await binding.limit({ key: ip });
  return success ? 0 : 60;
}

async function handleMcp(request, env, ctx, cfg) {
  if (request.method !== "POST") return send(405, rpcError(-32000, "Method not allowed. Send MCP JSON-RPC messages with POST."), { Allow: "POST, OPTIONS" });

  const wait = await limited(env, cfg, request.headers.get("CF-Connecting-IP") || "");
  if (wait) return send(429, rpcError(-32000, `Too many requests. Try again in ${wait} s.`), { "Retry-After": String(wait) });

  const tooLarge = () => send(413, rpcError(-32000, `Request body over ${cfg.maxBody} bytes.`));
  if (Number(request.headers.get("Content-Length") || 0) > cfg.maxBody) return tooLarge();
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > cfg.maxBody) return tooLarge();
  let parsedBody;
  try {
    parsedBody = JSON.parse(raw);
  } catch {
    return send(400, rpcError(-32700, "Parse error: the body is not valid JSON."));
  }

  const mcp = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await mcp.connect(transport);
  const res = await transport.handleRequest(request, { parsedBody });
  ctx.waitUntil(Promise.resolve().then(() => mcp.close()).catch(() => {}));
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...CORS, "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" })) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    const cfg = configure(env);
    const path = new URL(request.url).pathname;
    try {
      if (request.method === "OPTIONS") return send(204, "");
      if (path === "/healthz") return send(200, { ok: true, version: VERSION });
      if (path === "/" && request.method === "GET") {
        return send(200, "MedCE Hub MCP server (Streamable HTTP). Endpoint: /mcp. Docs: https://api.medcehub.com/\n");
      }
      if (path !== "/mcp") return send(404, { error: "Not found. The MCP endpoint is /mcp." });
      return await handleMcp(request, env, ctx, cfg);
    } catch (e) {
      console.error("request failed:", e?.message || e);
      return send(500, rpcError(-32603, "Internal error while handling the request."));
    }
  },
};
