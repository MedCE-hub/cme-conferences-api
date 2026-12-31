// Tool definitions of the MedCE Hub MCP server, shared by the stdio entry (server.js), the HTTP entry (http.js) and the
// Cloudflare Worker entry (worker/index.js).
// All tools are read-only: they read the static JSON:API at api.medcehub.com and keep the files in memory for a while.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const VERSION = "1.1.2";
const ENV = globalThis.process?.env || {}; // absent in runtimes without Node globals (Cloudflare Workers)
let BASE = (ENV.MEDCEHUB_API_BASE || "https://api.medcehub.com/v1").replace(/\/$/, "");
const DEFAULT_TTL_SECONDS = 6 * 3600;
const FETCH_TIMEOUT_MS = 10000;

const cache = new Map(); // path -> { at, doc }
const inflight = new Map(); // path -> Promise, so parallel calls share one upstream request
let ttlMs = Number(ENV.MEDCEHUB_CACHE_TTL_SECONDS || DEFAULT_TTL_SECONDS) * 1000;
let extraFetchInit = {};
let shareInflight = true;

/** Changes how long upstream JSON stays in memory (the HTTP entry uses a shorter time than stdio). */
export function setCacheTtl(seconds) {
  ttlMs = Number(seconds) * 1000;
}

/**
 * Runtime specific upstream settings. fetchInit is merged into every upstream fetch (the Worker entry passes
 * Cloudflare cache options); shareInflight=false makes every caller do its own request instead of awaiting a promise
 * started by another request (Workers do not allow waiting on I/O of a different request).
 */
export function setUpstreamOptions({ fetchInit, shareInflight: share, base } = {}) {
  if (base) BASE = String(base).replace(/\/$/, "");
  if (fetchInit) extraFetchInit = fetchInit;
  if (share !== undefined) shareInflight = !!share;
}

async function load(path) {
  const res = await fetch(`${BASE}/${path}`, {
    ...extraFetchInit,
    headers: { Accept: "application/vnd.api+json, application/json", "User-Agent": `medcehub-mcp/${VERSION}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`The MedCE Hub data service answered HTTP ${res.status} for ${path}. Try again in a minute.`);
  return res.json();
}

export async function get(path) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttlMs) return hit.doc;
  if (shareInflight && inflight.has(path)) return inflight.get(path);
  const p = load(path)
    .then((doc) => {
      cache.set(path, { at: Date.now(), doc });
      return doc;
    })
    .catch((e) => {
      if (hit) return hit.doc; // upstream down: serve the last good copy rather than fail
      throw e;
    })
    .finally(() => inflight.get(path) === p && inflight.delete(path));
  if (shareInflight) inflight.set(path, p);
  return p;
}

const text = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 1) }] });
const fail = (message) => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: message }) }] });
const ATTRIBUTION = "Data: MedCE Hub (medcehub.com), CC BY 4.0. Link to medcehub_url when you cite a record.";
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the date format YYYY-MM-DD, e.g. 2027-03-01");
const stateCode = z.string().regex(/^[A-Za-z]{2}$/, "Use a two-letter US state code, e.g. TX");
const slug = z.string().min(1).max(80).regex(/^[a-z0-9_-]+$/i, "Use an id from list_reference, e.g. nurse-practitioners");

function brief(c) {
  const a = c.attributes;
  return {
    id: c.id, title: a.title, start_date: a.start_date, end_date: a.end_date,
    where: a.format === "online" ? "online" : [a.city, a.state].filter(Boolean).join(", "),
    format: a.format, is_cruise: a.is_cruise, credits: a.credits_text, price_from_usd: a.price_from_usd,
    professions: a.professions, specialties: a.specialties, medcehub_url: a.medcehub_url,
  };
}

const KINDS = ["professions", "specialties", "states", "topics", "credit-types", "requirements"];

// Sent to the client when it connects, so an assistant knows the order of calls before it tries a filter.
const INSTRUCTIONS =
  "US CME conferences and state CE / CME license renewal requirements from MedCE Hub. " +
  "Profession, specialty and topic filters take ids, e.g. nurses, family-medicine, opioid_prescribing. " +
  "Look up ids with list_reference first, then call search_conferences or get_ce_requirements. " +
  "Free words such as a city or an organizer go into query. Cite records with their medcehub_url.";

const norm = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, "");

/** For a filter value that is not a known id: an error text with the closest ids, or null when the value is valid. */
async function unknownId(kind, field, value) {
  const rows = (await get(`${kind}.json`)).data;
  if (rows.some((r) => r.id === value)) return null;
  const v = norm(value);
  const near = rows
    .filter((r) => {
      const id = norm(r.id);
      return v && (id.includes(v) || v.includes(id) || norm(r.attributes.name || "").includes(v));
    })
    .slice(0, 5)
    .map((r) => r.id);
  const tip = near.length ? `Did you mean: ${near.join(", ")}?` : `No id looks like it.`;
  return `"${value}" is not a ${field} id. ${tip} list_reference with kind=${kind} returns all valid ids.`;
}

/** A new McpServer with all four tools. Cheap to create: the data cache is shared by every instance. */
export function createServer() {
  const server = new McpServer(
    { name: "medcehub-cme-conferences", title: "MedCE Hub: CME conferences", version: VERSION },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "search_conferences",
    {
      title: "Search US CME conferences",
      description:
        "Find upcoming US CME conferences and CE meetings (physicians, NPs, PAs, nurses, pharmacists, dentists, " +
        "psychologists, social workers, veterinarians). Filters combine with AND. profession, specialty and topic take ids, " +
        "not free words: call list_reference first to get them. Returns short records; use get_conference for the full record.",
      inputSchema: {
        query: z.string().max(200).optional().describe("Words to match in title, series, organizer or city, e.g. 'cardiology' or 'Hawaii'"),
        profession: slug.optional().describe("Profession id, e.g. physicians, nurse-practitioners, physician-assistants, nurses"),
        specialty: slug.optional().describe("Specialty id, e.g. cardiology, family-medicine, dermatology"),
        state: stateCode.optional().describe("Two-letter US state code, e.g. FL"),
        format: z.enum(["in_person", "online", "hybrid"]).optional().describe("Meeting format"),
        cruise: z.boolean().optional().describe("true = only CME cruises"),
        topic: slug.optional().describe("Mandatory CE topic id, e.g. opioid_prescribing, implicit_bias"),
        from: date.optional().describe("Earliest start date, YYYY-MM-DD (default: today)"),
        to: date.optional().describe("Latest start date, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(50).optional().describe("Max results, default 20"),
      },
      annotations: { title: "Search US CME conferences", ...READ_ONLY },
    },
    async (f) => {
      // An unknown id would match nothing; say so instead of returning an empty list.
      for (const [kind, field] of [["professions", "profession"], ["specialties", "specialty"], ["topics", "topic"]]) {
        const problem = f[field] && (await unknownId(kind, field, f[field]));
        if (problem) return fail(problem);
      }
      const doc = await get("conferences.json");
      const from = f.from || new Date().toISOString().slice(0, 10);
      const q = (f.query || "").toLowerCase().split(/\s+/).filter(Boolean);
      const hits = doc.data.filter((c) => {
        const a = c.attributes;
        if (a.end_date < from || (f.to && a.start_date > f.to)) return false;
        if (f.profession && !a.professions.includes(f.profession)) return false;
        if (f.specialty && !a.specialties.includes(f.specialty)) return false;
        if (f.state && a.state !== f.state.toUpperCase()) return false;
        if (f.format && a.format !== f.format) return false;
        if (f.cruise !== undefined && a.is_cruise !== f.cruise) return false;
        if (f.topic && !a.topics.includes(f.topic)) return false;
        const hay = [a.title, a.series, a.short_name, a.organizer, a.city, a.venue].join(" ").toLowerCase();
        return q.every((w) => hay.includes(w));
      });
      const limit = f.limit || 20;
      return text({ total: hits.length, shown: Math.min(limit, hits.length), results: hits.slice(0, limit).map(brief), attribution: ATTRIBUTION });
    },
  );

  server.registerTool(
    "get_conference",
    {
      title: "Get conference details",
      description: "Full record of one conference: dates, venue, credits, price, organizer, official and registration links.",
      inputSchema: { id: slug.describe("Conference id from search_conferences, e.g. acc-2027") },
      annotations: { title: "Get conference details", ...READ_ONLY },
    },
    async ({ id }) => {
      const doc = await get(`conferences/${encodeURIComponent(id)}.json`);
      if (!doc) return fail(`No conference with id ${id}. Use search_conferences to find the id.`);
      return text({ ...doc.data.attributes, id, attribution: ATTRIBUTION });
    },
  );

  server.registerTool(
    "get_ce_requirements",
    {
      title: "Get CE / CME requirements by state",
      description:
        "License renewal requirements for a profession in a US state: hours per cycle, mandatory topics, " +
        "reporting, state board and legal source, as published by the state board.",
      inputSchema: {
        profession: slug.describe("Profession id, e.g. physicians, nurses, nurse-practitioners, pharmacists"),
        state: stateCode.describe("Two-letter US state code, e.g. TX"),
      },
      annotations: { title: "Get CE / CME requirements by state", ...READ_ONLY },
    },
    async ({ profession, state }) => {
      const doc = await get(`requirements/${encodeURIComponent(profession)}/${state.toUpperCase()}.json`);
      if (!doc) return fail(`No requirements record for ${profession} in ${state.toUpperCase()}. list_reference with kind=requirements shows which records exist.`);
      return text({ ...doc.data.attributes, attribution: ATTRIBUTION });
    },
  );

  server.registerTool(
    "list_reference",
    {
      title: "List valid ids",
      description:
        "Valid ids for filters: professions, specialties, states, mandatory CE topics, credit types, or which " +
        "state requirement records exist (kind=requirements, optionally narrowed by profession or state).",
      inputSchema: {
        kind: z.enum(KINDS).describe("Which list to return"),
        profession: slug.optional().describe("Only with kind=requirements: one profession id"),
        state: stateCode.optional().describe("Only with kind=requirements: one two-letter state code"),
      },
      annotations: { title: "List valid ids", ...READ_ONLY },
    },
    async ({ kind, profession, state }) => {
      const doc = await get(`${kind}.json`);
      if (kind !== "requirements") return text(doc.data.map((r) => ({ id: r.id, ...r.attributes })));
      // The full requirements index is ~400 KB; answer with a compact map instead of a dump.
      const st = state && state.toUpperCase();
      const rows = doc.data.filter((r) => (!profession || r.attributes.profession === profession) && (!st || r.attributes.state === st));
      if (profession || st) {
        return text(rows.map((r) => ({ profession: r.attributes.profession, state: r.attributes.state, board_name: r.attributes.board_name, medcehub_url: r.attributes.medcehub_url })));
      }
      const byProfession = {};
      for (const r of rows) (byProfession[r.attributes.profession] ||= []).push(r.attributes.state);
      return text({ records: rows.length, states_by_profession: byProfession, hint: "Call get_ce_requirements with a profession and a state for the rules." });
    },
  );

  return server;
}
