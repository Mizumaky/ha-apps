// Reddit MCP server (Arctic Shift archive) for Home Assistant OS.
//
// One HTTP endpoint: POST/GET/DELETE /<secret_path>/mcp, MCP Streamable HTTP, stateless.
// Anything else returns 404, so without the secret the server looks like nothing is there.
// Cloudflare (tunnel + WAF) sits in front; this file is the last line of defence.

import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerTools } from "./tools.js";
import { openDb } from "./db.js";
import { runIngest } from "./ingest.js";

// Home Assistant writes the app's options to /data/options.json. Env vars are for local testing.
function loadOptions() {
  try { return JSON.parse(fs.readFileSync("/data/options.json", "utf8")); } catch { return {}; }
}
const opts = loadOptions();
const SECRET = String(opts.secret_path || process.env.SECRET_PATH || "");
const PORT = Number(process.env.PORT || 8099);
const MAX_BODY = 1_000_000;

if (!/^[A-Za-z0-9_-]{24,}$/.test(SECRET)) {
  console.error("secret_path must be at least 24 characters of A-Z a-z 0-9 _ -. Set it in the app's Configuration tab.");
  process.exit(1);
}
const MCP_PATH = `/${SECRET}/mcp`;
const MCP_PATH_BUF = Buffer.from(MCP_PATH);

function pathMatches(p) {
  const b = Buffer.from(p);
  return b.length === MCP_PATH_BUF.length && crypto.timingSafeEqual(b, MCP_PATH_BUF);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function send(res, status, body, type = "text/plain") {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

function newServer() {
  const server = new McpServer(
    { name: "Reddit (Arctic Shift archive)", version: "3.0.0" },
    { instructions:
        "Reddit posts and comments from the Arctic Shift archive. Web search does not reach Reddit, so use these tools for it.\n" +
        "Typical flow: find_subreddits (a few name stems) -> search_posts on the 1-3 best subreddits in ONE call " +
        "(rank=comments to find the main threads on a topic) -> get_thread on the 2-4 most promising posts.\n" +
        "search_posts runs on a local copy and is fast; a subreddit searched for the first time starts copying then, " +
        "and the result says how far back the copy reaches." },
  );
  registerTools(server);
  return server;
}

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  // Log the method and whether the path matched, never the path itself (it is the secret).
  const matched = pathMatches(url.pathname);

  if (url.pathname === "/healthz") return send(res, 200, "ok");
  if (!matched) {
    console.log(`${new Date().toISOString()} ${req.method} <other path> 404`);
    return send(res, 404, "Not found");
  }

  if (req.method === "GET" || req.method === "DELETE") {
    // Stateless server: no SSE stream to resume, no session to delete.
    return send(res, 405, JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }), "application/json");
  }
  if (req.method !== "POST") return send(res, 405, "Method not allowed");

  let body;
  try { body = await readJson(req); } catch {
    return send(res, 400, JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }), "application/json");
  }

  const started = Date.now();
  const server = newServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error("request failed:", e);
    if (!res.headersSent) send(res, 500, JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }), "application/json");
  }
  const what = Array.isArray(body) ? body.map((m) => m.method).join(",") : body?.method === "tools/call" ? `tools/call ${body.params?.name}` : body?.method;
  console.log(`${new Date().toISOString()} POST mcp ${what} ${res.statusCode} ${Date.now() - started}ms`);
});

openDb();
runIngest(); // runs forever in the background
httpServer.listen(PORT, "0.0.0.0", () => console.log(`Reddit MCP listening on :${PORT} (path hidden)`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => httpServer.close(() => process.exit(0)));
