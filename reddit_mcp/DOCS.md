# Reddit MCP

Read-only access to the Arctic Shift Reddit archive, served as an MCP endpoint for Claude.

## Configuration

- `secret_path`: at least 24 characters of `A-Z a-z 0-9 _ -`. The endpoint is
  `http://<this app's hostname>:8099/<secret_path>/mcp`. Every other path returns 404.

## Exposing it

Route a Cloudflare Tunnel hostname to `http://<hostname from the Info page>:8099`.
Keep a WAF rule in front of it that allows only Anthropic's outbound range.

## How searching works

The archive's own keyword search times out on most subreddits and cannot rank, so
`search_posts` searches a local copy instead. The first time a subreddit is searched,
the app starts copying its posts (titles, start of the body, scores, comment counts)
into `/data/reddit.sqlite`, newest first, back 3 years, and keeps it topped up hourly
while it is in use. A small subreddit is complete within seconds; a very busy one
(about 100 posts a day) takes roughly half an hour, done once in the background.
Copying pauses whenever a session is asking the archive something.

Searches then run locally: whole words with plural forms, "phrases", OR and -exclude,
across up to 5 subreddits at once, ranked by relevance and comment count, in
milliseconds. Each result says how far back the copy of each subreddit reaches.

Expect a few hundred MB on disk for a few busy subreddits. Deleting the file resets
the copy; it is rebuilt as subreddits are searched again.

`get_thread`, `get_comments` and `find_subreddits` ask the archive directly.
Web search does not reach Reddit, so sessions should use these tools for it.

## Logs

Each MCP call is logged with its method and duration. The secret path is never logged.
