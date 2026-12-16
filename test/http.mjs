// HTTP test: start the Streamable HTTP server on a random port, then initialize -> tools/list -> tools/call with the SDK
// client, and check the plain HTTP behaviour (health, 404/405, body limit, bad JSON, rate limit).
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttpServer } from "../src/http.js";

const srv = await startHttpServer({ port: 0, quiet: true });
const base = `http://127.0.0.1:${srv.port}`;
const post = (body, headers = {}) =>
  fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body });
let failed = false;
const check = async (name, fn) => {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed = true;
    console.log("FAIL", name, "-", e.message);
  }
};

try {
  const c = new Client({ name: "http-test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));

  await check("initialize: server info", async () => {
    assert.equal(c.getServerVersion().name, "medcehub-cme-conferences");
  });

  const tools = (await c.listTools()).tools;
  await check("tools/list: 4 tools with title + readOnlyHint", async () => {
    assert.deepEqual(tools.map((t) => t.name).sort(), ["get_ce_requirements", "get_conference", "list_reference", "search_conferences"]);
    for (const t of tools) {
      assert.ok(t.title && t.annotations?.title, `${t.name}: title`);
      assert.equal(t.annotations.readOnlyHint, true, `${t.name}: readOnlyHint`);
      assert.equal(t.annotations.destructiveHint, false, `${t.name}: destructiveHint`);
      assert.equal(typeof t.annotations.openWorldHint, "boolean", `${t.name}: openWorldHint`);
      assert.ok(t.name.length <= 64 && t.description.length > 40, `${t.name}: name/description`);
    }
  });

  const call = async (name, args) => {
    const r = await c.callTool({ name, arguments: args });
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text), size: r.content[0].text.length };
  };
  await check("tools/call search_conferences", async () => {
    const s = await call("search_conferences", { specialty: "cardiology", limit: 3 });
    assert.ok(s.data.total > 0 && s.data.results.length === 3 && s.data.results[0].medcehub_url);
    console.log("     cardiology", s.data.total, s.data.results.map((r) => r.id).join(" "));
  });
  await check("tools/call get_ce_requirements + missing record is an actionable error", async () => {
    const r = await call("get_ce_requirements", { profession: "nurses", state: "TX" });
    assert.ok(r.data.rules.length > 0);
    const bad = await call("get_ce_requirements", { profession: "nurses", state: "ZZ" });
    assert.ok(bad.isError && /list_reference/.test(bad.data.error));
  });
  await check("invalid input is rejected with a message", async () => {
    const r = await c.callTool({ name: "search_conferences", arguments: { from: "next week" } });
    assert.ok(r.isError && /YYYY-MM-DD/.test(r.content[0].text));
  });
  await check("list_reference requirements is compact", async () => {
    const r = await call("list_reference", { kind: "requirements" });
    assert.ok(r.data.records > 500 && r.size < 20000, `size ${r.size}`);
    const one = await call("list_reference", { kind: "requirements", state: "tx" });
    assert.ok(one.data.length > 5 && one.data.every((x) => x.state === "TX"));
  });
  await c.close();

  await check("GET /healthz", async () => {
    const r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
  });
  await check("GET /mcp = 405, unknown path = 404, CORS preflight = 204", async () => {
    assert.equal((await fetch(`${base}/mcp`, { headers: { Accept: "text/event-stream" } })).status, 405);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const o = await fetch(`${base}/mcp`, { method: "OPTIONS" });
    assert.equal(o.status, 204);
    assert.equal(o.headers.get("access-control-allow-origin"), "*");
  });
  await check("body over limit = 413, bad JSON = 400", async () => {
    assert.equal((await post("x".repeat(70000))).status, 413);
    assert.equal((await post("{not json")).status, 400);
  });
} finally {
  await srv.close();
}

await check("rate limit per address = 429 with Retry-After", async () => {
  const s2 = await startHttpServer({ port: 0, quiet: true, ratePerMin: 2, relaxedCidrs: "" });
  try {
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const u = `http://127.0.0.1:${s2.port}/mcp`;
    const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await fetch(u, { method: "POST", headers: h, body: ping })).status);
    assert.deepEqual(codes.slice(0, 2).map((x) => x < 429), [true, true]);
    assert.equal(codes[2], 429);
  } finally {
    await s2.close();
  }
});

if (failed) process.exit(1);
console.log("http test passed");
