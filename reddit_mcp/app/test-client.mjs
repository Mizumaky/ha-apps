// Smoke test: speaks MCP to the running server like claude.ai would.
// Usage: node test-client.mjs <base-url-including-secret-path>  e.g. http://localhost:8099/<secret>/mcp
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.argv[2];
const calls = JSON.parse(process.argv[3] || "[]");
const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
console.log("server:", JSON.stringify(client.getServerVersion()));
const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));
for (const [name, args] of calls) {
  const t0 = Date.now();
  const r = await client.callTool({ name, arguments: args });
  console.log(`\n=== ${name} ${JSON.stringify(args)} (${Date.now() - t0}ms, isError=${!!r.isError}) ===\n${r.content.map((c) => c.text).join("\n")}`);
}
await client.close();
