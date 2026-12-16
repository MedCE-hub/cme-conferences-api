// Worker test: start the Cloudflare Worker locally with `wrangler dev`, then initialize -> tools/list -> one tools/call per
// tool with the SDK client, and check the plain HTTP behaviour (health, 404/405, CORS, body limit, bad JSON, rate limit).
// Set MCP_WORKER_URL to test an already running Worker instead (e.g. http://127.0.0.1:8787); the rate limit check is
// skipped then, because it uses up the limit of the calling address.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const WRANGLER = "wrangler@4.169.1";
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let child = null;
let base = process.env.MCP_WORKER_URL?.replace(/\/$/, "");
if (!base) {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn("npx", ["-y", WRANGLER, "dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort())], {
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const until = Date.now() + 90000;
  for (;;) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {}
    if (Date.now() > until || child.exitCode !== null) {
      console.log(log.slice(-3000));
      throw new Error("wrangler dev did not start");
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
const stop = () => {
  if (child && child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
  }
};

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
  const c = new Client({ name: "worker-test", version: "1" });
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
    }
  });

  const call = async (name, args) => {
    const r = await c.callTool({ name, arguments: args });
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text), size: r.content[0].text.length };
  };
  let firstId;
  await check("tools/call search_conferences", async () => {
    const s = await call("search_conferences", { specialty: "cardiology", limit: 3 });
    assert.ok(s.data.total > 0 && s.data.results.length === 3 && s.data.results[0].medcehub_url);
    firstId = s.data.results[0].id;
    console.log("     cardiology", s.data.total, s.data.results.map((r) => r.id).join(" "));
  });
  await check("tools/call get_conference + unknown id is an actionable error", async () => {
    const r = await call("get_conference", { id: firstId });
    assert.ok(r.data.title && r.data.medcehub_url);
    console.log("     ", r.data.title);
    const bad = await call("get_conference", { id: "no-such-conference-0000" });
    assert.ok(bad.isError && /search_conferences/.test(bad.data.error));
  });
  await check("tools/call get_ce_requirements", async () => {
    const r = await call("get_ce_requirements", { profession: "nurses", state: "TX" });
    assert.ok(r.data.rules.length > 0);
    console.log("      TX nurses:", r.data.board_name, r.data.rules.length, "rules");
  });
  await check("tools/call list_reference", async () => {
    const p = await call("list_reference", { kind: "professions" });
    assert.ok(p.data.length > 5);
    const r = await call("list_reference", { kind: "requirements" });
    assert.ok(r.data.records > 500 && r.size < 20000, `size ${r.size}`);
    console.log("      professions", p.data.length, "requirement records", r.data.records);
  });
  await check("invalid input is rejected with a message", async () => {
    const r = await c.callTool({ name: "search_conferences", arguments: { from: "next week" } });
    assert.ok(r.isError && /YYYY-MM-DD/.test(r.content[0].text));
  });
  await c.close();

  await check("GET /healthz", async () => {
    const r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
  });
  await check("GET /mcp = 405, unknown path = 404, CORS preflight = 204, CORS on POST", async () => {
    assert.equal((await fetch(`${base}/mcp`, { headers: { Accept: "text/event-stream" } })).status, 405);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const o = await fetch(`${base}/mcp`, { method: "OPTIONS", headers: { Origin: "https://example.org", "Access-Control-Request-Method": "POST" } });
    assert.equal(o.status, 204);
    assert.equal(o.headers.get("access-control-allow-origin"), "*");
    const p = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }), { Origin: "https://example.org" });
    assert.equal(p.status, 200);
    assert.equal(p.headers.get("access-control-allow-origin"), "*");
  });
  await check("body over limit = 413, bad JSON = 400", async () => {
    assert.equal((await post("x".repeat(70000))).status, 413);
    assert.equal((await post("{not json")).status, 400);
  });
  if (child) {
    await check("rate limit per address = 429 with Retry-After", async () => {
      const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      let got = null;
      for (let i = 0; i < 70 && !got; i++) {
        const r = await post(ping);
        if (r.status === 429) got = r;
      }
      assert.ok(got, "no 429 after 70 requests");
      assert.ok(Number(got.headers.get("retry-after")) > 0);
    });
  }
} finally {
  stop();
}

if (failed) process.exit(1);
console.log("worker test passed");
