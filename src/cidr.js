// IPv4 CIDR matching for rate-limit allowlists, shared by the Node HTTP entry and the Cloudflare Worker entry.

// Published outbound ranges of large hosted MCP clients (many users share them).
export const HOSTED_CLIENT_RANGES = "160.79.104.0/21,153.61.208.0/20";

export function ip4(s) {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s || "");
  return m ? ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0 : null;
}

export function parseCidrs(list) {
  return list.split(",").map((c) => c.trim()).filter(Boolean).map((c) => {
    const [addr, bits] = c.split("/");
    const n = Number(bits ?? 32);
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    return { net: (ip4(addr) & mask) >>> 0, mask };
  });
}

export const inCidrs = (ip, cidrs) => {
  const v = ip4(ip);
  return v !== null && cidrs.some((c) => ((v & c.mask) >>> 0) === c.net);
};
