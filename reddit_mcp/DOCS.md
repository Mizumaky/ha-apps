# Reddit MCP

Read-only access to the Arctic Shift Reddit archive, served as an MCP endpoint for Claude.

## Configuration

- `secret_path`: at least 24 characters of `A-Z a-z 0-9 _ -`. The endpoint is
  `http://<this app's hostname>:8099/<secret_path>/mcp`. Every other path returns 404.

## Exposing it

Route a Cloudflare Tunnel hostname to `http://<hostname from the Info page>:8099`.
Keep a WAF rule in front of it that allows only Anthropic's outbound range.

## How searching works

The archive times out on long or open-ended date ranges, so `search_posts` and
`get_comments` always ask it in closed, month-sized windows, newest first. Without
`after` they reach back 3 years. Where the archive's text search times out, the
window is read post by post and matched locally; a window that still times out is
halved down to 2 days, then skipped and listed in the result. A call stops after
about 35 seconds and returns a `before`/`after` value to continue from.

For searching all of Reddit or by relevance, use web search and pass the links
to `get_thread`, which accepts Reddit links as well as post ids.

## Logs

Each MCP call is logged with its method and duration. The secret path is never logged.
