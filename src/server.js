#!/usr/bin/env node
// MCP server for the MedCE Hub CME conferences API over stdio: lets AI assistants search US CME conferences and look up
// CE / CME requirements by state. Read-only; data is fetched from the static JSON:API and cached in memory.
// The same tools are served over Streamable HTTP by src/http.js.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./tools.js";

await createServer().connect(new StdioServerTransport());
