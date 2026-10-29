# Reddit MCP

Read-only access to the Arctic Shift Reddit archive, served as an MCP endpoint for Claude.

## Configuration

- `secret_path`: at least 24 characters of `A-Z a-z 0-9 _ -`. The endpoint is
  `http://<this app's hostname>:8099/<secret_path>/mcp`. Every other path returns 404.

## Exposing it

Route a Cloudflare Tunnel hostname to `http://<hostname from the Info page>:8099`.
Keep a WAF rule in front of it that allows only Anthropic's outbound range.

## Logs

Each MCP call is logged with its method and duration. The secret path is never logged.
