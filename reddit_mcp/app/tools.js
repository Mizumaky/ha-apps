// The four Reddit tools. Names and parameters match the Cloudflare Worker version,
// so existing chats and prompts keep working.

import { z } from "zod";
import { arcticGet, parseWhen, UpstreamError } from "./arctic.js";

const FRESH_WINDOW_S = 36 * 3600; // engagement numbers are placeholders before this
const SCAN_PAGES = 10;            // local-filter fallback: up to 10 x 100 posts
const POST_BODY_CHARS = 6000;     // get_thread post body cap

const POST_FIELDS = "id,subreddit,title,author,created_utc,score,num_comments,url,link_flair_text,over_18";
const COMMENT_FIELDS = "id,link_id,parent_id,subreddit,author,created_utc,score,body";

// ---------- formatting helpers ----------

const day = (utc) => new Date(utc * 1000).toISOString().slice(0, 10);
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const clip = (s, n) => {
  const t = oneLine(s);
  if (n <= 0) return "";
  return t.length <= n ? t : t.slice(0, n) + ` … (+${t.length - n} chars)`;
};
const stripPrefix = (id) => String(id).trim().replace(/^t[13]_/, "");
const permalink = (p) => `https://reddit.com/r/${p.subreddit}/comments/${p.id}/`;

function engagement(p) {
  if (Date.now() / 1000 - p.created_utc < FRESH_WINDOW_S) return "score/comments not yet counted";
  return `score ${p.score} | ${p.num_comments} comments`;
}

function postHeader(p) {
  const bits = [`r/${p.subreddit}`, day(p.created_utc), engagement(p), `u/${p.author}`];
  if (p.link_flair_text) bits.push(`flair: ${p.link_flair_text}`);
  if (p.over_18) bits.push("NSFW");
  return bits.join(" | ");
}

function isExternalLink(p) {
  return p.url && !/reddit\.com\/r\/[^/]+\/comments\//.test(p.url) && !p.url.includes("/r/" + p.subreddit + "/");
}

function renderPostList(posts, excerptChars) {
  return posts.map((p) => {
    const lines = [`[${p.id}] ${postHeader(p)}`, oneLine(p.title)];
    if (isExternalLink(p)) lines.push(`link: ${p.url}`);
    const ex = clip(p.selftext, excerptChars);
    if (ex) lines.push(ex);
    return lines.join("\n");
  }).join("\n\n");
}

function pagingHint(items, sort) {
  if (!items.length) return "";
  const last = items[items.length - 1].created_utc;
  return sort === "asc"
    ? `For later results, call again with after=${last}.`
    : `For older results, call again with before=${last}.`;
}

function ok(text) { return { content: [{ type: "text", text }] }; }
function fail(e) {
  const msg = e instanceof UpstreamError ? e.message : `Unexpected error: ${e?.message || e}`;
  return { content: [{ type: "text", text: msg }], isError: true };
}
const guarded = (fn) => async (args) => { try { return await fn(args); } catch (e) { return fail(e); } };

// ---------- search_posts with local-filter fallback ----------

async function scanAndFilter({ subreddit, author, query, after, before, limit, sort }) {
  // Page through posts without `query` (fast and reliable upstream), match locally.
  // Same semantics as upstream: case-insensitive substring over title + selftext.
  const needle = query.toLowerCase();
  const matches = [];
  let scanned = 0, exhausted = false, cursorAfter = after, cursorBefore = before;
  let first = null, lastSeen = null;
  for (let page = 0; page < SCAN_PAGES && matches.length < limit; page++) {
    const data = await arcticGet("/posts/search", {
      subreddit, author, after: cursorAfter, before: cursorBefore, limit: 100, sort,
      fields: POST_FIELDS + ",selftext",
    });
    if (!data.length) { exhausted = true; break; }
    for (const p of data) {
      scanned++;
      first ??= p.created_utc;
      lastSeen = p.created_utc;
      if ((String(p.title ?? "") + "\n" + String(p.selftext ?? "")).toLowerCase().includes(needle)) {
        matches.push(p);
        if (matches.length >= limit) break;
      }
    }
    if (data.length < 100) { exhausted = true; break; }
    if (sort === "asc") cursorAfter = data[data.length - 1].created_utc;
    else cursorBefore = data[data.length - 1].created_utc;
  }
  return { matches, scanned, exhausted, first, lastSeen };
}

async function searchPosts(a) {
  if (!a.subreddit && !a.author) throw new UpstreamError("bad_request", "Set `subreddit` or `author`.");
  const subreddit = a.subreddit?.replace(/^\/?r\//i, "");
  const author = a.author?.replace(/^\/?u\//i, "");
  const after = parseWhen(a.after), before = parseWhen(a.before);
  const limit = a.limit ?? 25, sort = a.sort ?? "desc", excerpt = a.excerpt_chars ?? 500;
  const fields = POST_FIELDS + (excerpt > 0 ? ",selftext" : "");

  if (!a.query) {
    const posts = await arcticGet("/posts/search", { subreddit, author, after, before, limit, sort, fields });
    if (!posts.length) return ok("No posts found for these filters.");
    return ok(`${renderPostList(posts, excerpt)}\n\n--- ${posts.length} post(s). ${pagingHint(posts, sort)} ---`);
  }

  try {
    const posts = await arcticGet("/posts/search",
      { subreddit, author, query: a.query, after, before, limit, sort, fields }, { retryOn422: 0 });
    if (!posts.length) return ok(`No posts contain "${a.query}" for these filters.`);
    return ok(`${renderPostList(posts, excerpt)}\n\n--- ${posts.length} post(s) containing "${a.query}". ${pagingHint(posts, sort)} ---`);
  } catch (e) {
    if (!(e instanceof UpstreamError) || e.kind !== "search_timeout") throw e;
  }

  // Upstream text search gave up: scan and match here instead.
  const r = await scanAndFilter({ subreddit, author, query: a.query, after, before, limit, sort });
  const range = r.scanned ? `${day(Math.min(r.first, r.lastSeen))} to ${day(Math.max(r.first, r.lastSeen))}` : "nothing";
  let note = `Arctic Shift's own text search gave up, so this tool scanned ${r.scanned} post(s) (${range}) and matched "${a.query}" itself.`;
  if (r.exhausted && r.matches.length < limit) note += " That covers every archived post for these filters.";
  else if (r.lastSeen) note += ` Not scanned: posts ${sort === "asc" ? "after" : "before"} that range. Continue with ${sort === "asc" ? "after" : "before"}=${r.lastSeen}.`;
  if (!r.matches.length) return ok(`No posts contain "${a.query}".\n\n--- ${note} ---`);
  return ok(`${renderPostList(r.matches, excerpt)}\n\n--- ${r.matches.length} post(s). ${note} ---`);
}

// ---------- get_thread ----------

async function getThread(a) {
  const id = stripPrefix(a.post_id);
  const maxComments = a.max_comments ?? 60, maxChars = a.max_chars ?? 12000, sort = a.sort ?? "asc";
  const posts = await arcticGet("/posts/ids", { ids: id, fields: POST_FIELDS + ",selftext" });
  if (!posts.length) return ok(`No post with id ${id} in the archive.`);
  const p = posts[0];
  const comments = await arcticGet("/comments/search",
    { link_id: id, limit: maxComments, sort, fields: COMMENT_FIELDS });

  const head = [postHeader(p), oneLine(p.title), permalink(p)];
  if (isExternalLink(p)) head.push(`link: ${p.url}`);
  const body = clip(p.selftext, POST_BODY_CHARS);

  // Rebuild the tree from parent_id. Replies whose parent was not fetched become roots.
  const byId = new Map(comments.map((c) => [c.id, c]));
  const kids = new Map();
  const roots = [];
  for (const c of comments) {
    const parent = String(c.parent_id || "");
    if (parent.startsWith("t1_") && byId.has(parent.slice(3))) {
      const k = parent.slice(3);
      if (!kids.has(k)) kids.set(k, []);
      kids.get(k).push(c);
    } else {
      roots.push(c);
    }
  }
  const lines = [];
  let used = 0, shown = 0, cut = false;
  const walk = (c, depth) => {
    if (cut) return;
    const orphan = depth === 0 && String(c.parent_id).startsWith("t1_") ? " (reply to a comment not fetched)" : "";
    const line = `${"  ".repeat(depth)}u/${c.author} (score ${c.score})${orphan}: ${oneLine(c.body)}`;
    if (used + line.length > maxChars) { cut = true; return; }
    lines.push(line); used += line.length + 1; shown++;
    for (const k of kids.get(c.id) || []) walk(k, depth + 1);
  };
  for (const r of roots) walk(r, 0);

  let footer = `--- ${shown} comment(s) shown.`;
  if (cut) footer += ` ${comments.length - shown} more fetched but cut by max_chars=${maxChars}.`;
  if (comments.length >= maxComments) footer += ` The thread may have more; this is the ${sort === "asc" ? "oldest" : "newest"} ${maxComments} (the archive cannot sort by score).`;
  footer += " ---";
  return ok([head.join("\n"), body, "--- COMMENTS ---", lines.join("\n") || "(no comments archived)", footer].filter(Boolean).join("\n\n"));
}

// ---------- get_comments ----------

async function getComments(a) {
  if (!a.subreddit && !a.author) throw new UpstreamError("bad_request", "Set `subreddit` or `author`.");
  const limit = a.limit ?? 25, sort = a.sort ?? "desc", excerpt = a.excerpt_chars ?? 600;
  const comments = await arcticGet("/comments/search", {
    subreddit: a.subreddit?.replace(/^\/?r\//i, ""), author: a.author?.replace(/^\/?u\//i, ""),
    after: parseWhen(a.after), before: parseWhen(a.before), limit, sort, fields: COMMENT_FIELDS,
  });
  if (!comments.length) return ok("No comments found for these filters.");
  const text = comments.map((c) => {
    const kind = String(c.parent_id).startsWith("t3_") ? "top-level" : "reply";
    return `[${c.id}] r/${c.subreddit} | ${day(c.created_utc)} | score ${c.score} | u/${c.author} | on post ${stripPrefix(c.link_id)} (${kind})\n${clip(c.body, excerpt)}`;
  }).join("\n\n");
  return ok(`${text}\n\n--- ${comments.length} comment(s). ${pagingHint(comments, sort)} ---`);
}

// ---------- find_subreddits ----------

async function findSubreddits(a) {
  const subs = await arcticGet("/subreddits/search", {
    subreddit_prefix: a.prefix.replace(/^\/?r\//i, ""), min_subscribers: a.min_subscribers, limit: a.limit ?? 20,
    fields: "display_name,subscribers,public_description,over18",
  });
  if (!subs.length) return ok(`No subreddit names start with "${a.prefix}".`);
  const size = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
  return ok(subs.map((s) =>
    `r/${s.display_name} — ${size(Number(s.subscribers ?? 0))} subscribers${s.over18 ? " | NSFW" : ""}` +
    (s.public_description ? `\n  ${clip(s.public_description, 200)}` : "")).join("\n"));
}

// ---------- registration ----------

const when = (what) => z.string().optional().describe(`${what}: ISO date (2026-06-01), epoch seconds, or relative shorthand: 7d, 3w, 6mo, 2y.`);
const RO = { readOnlyHint: true, openWorldHint: true };

export function registerTools(server) {
  server.registerTool("find_subreddits", {
    description:
      "Find subreddits whose NAME starts with a given prefix, returned largest-first by subscriber count. " +
      "This is a literal name-prefix match, not a topic or description search: prefix 'cook' returns r/Cooking, " +
      "r/cookingforbeginners, r/cookware; it will NOT return r/AskCulinary. To cover a topic, call this a few times " +
      "with different word stems. Use it before search_posts, which requires a specific subreddit.",
    inputSchema: {
      prefix: z.string().min(1).describe("Literal start of the subreddit name, case-insensitive. Try word stems ('photo', not 'photography tips')."),
      min_subscribers: z.number().int().min(0).optional().describe("Drop subreddits smaller than this. 10000 is a good floor for filtering out dead communities."),
      limit: z.number().int().min(1).max(100).default(20).describe("Max results, 1-100."),
    },
    annotations: RO,
  }, guarded(findSubreddits));

  server.registerTool("search_posts", {
    description:
      "Search posts in ONE subreddit or by ONE author. Set at least one of `subreddit` or `author`.\n\n" +
      "Important limits of the underlying archive:\n" +
      "- There is NO relevance or score ranking. Results are strictly chronological. `query` filters, it does not rank.\n" +
      "- `query` is a plain case-insensitive substring match over title + body, so it matches literal spellings only " +
      "('k8s' and 'kubernetes' are different searches). Run several narrow searches rather than one broad one.\n" +
      "- `query` requires `subreddit` or `author`; there is no archive-wide text search.\n" +
      "- Post bodies come back as excerpts. Use get_thread on an interesting id for the full text and discussion.\n" +
      "- When the archive's own text search gives up, this tool scans up to 1000 posts itself and says exactly which " +
      "date range it covered; continue with the before/after value it gives.\n" +
      "- A rate-limit error states how many seconds to wait; retrying sooner fails.",
    inputSchema: {
      subreddit: z.string().optional().describe("Subreddit name without the r/ prefix. Must exist exactly — use find_subreddits if unsure."),
      author: z.string().optional().describe("Reddit username without the u/ prefix."),
      query: z.string().optional().describe("Substring to match in title or body. Omit to browse the subreddit chronologically."),
      after: when("Only posts after this"),
      before: when("Only posts before this"),
      limit: z.number().int().min(1).max(100).default(25).describe("Max posts, 1-100."),
      sort: z.enum(["desc", "asc"]).default("desc").describe("desc = newest first (default), asc = oldest first."),
      excerpt_chars: z.number().int().min(0).max(4000).default(500).describe("Characters of post body per result. Set 0 for titles only when scanning broadly."),
    },
    annotations: RO,
  }, guarded(searchPosts));

  server.registerTool("get_thread", {
    description:
      "Fetch one post in full plus its comment tree, given a post id from search_posts. Comments are indented by reply " +
      "depth. If the post has more comments than `max_comments`, you get a page of them rather than the top-voted ones — " +
      "the archive cannot sort by score.",
    inputSchema: {
      post_id: z.string().min(1).describe("Reddit post id, e.g. 1wbgdch. The bare id, with or without the t3_ prefix."),
      max_comments: z.number().int().min(1).max(100).default(60).describe("Comments to fetch, 1-100."),
      max_chars: z.number().int().min(500).max(40000).default(12000).describe("Character budget for the rendered comment tree."),
      sort: z.enum(["asc", "desc"]).default("asc").describe("asc = original conversation order (default), desc = newest replies first."),
    },
    annotations: RO,
  }, guarded(getThread));

  server.registerTool("get_comments", {
    description:
      "Fetch comments chronologically from a subreddit or a user. Set at least one of `subreddit` or `author`.\n\n" +
      "NOTE: the archive has no comment text search — there is no `query` here, unlike search_posts. This tool is for " +
      "reading a user's comment history or sampling a subreddit's recent discussion, not for finding comments that " +
      "mention a term. To find discussion of a topic, use search_posts and then get_thread.",
    inputSchema: {
      subreddit: z.string().optional().describe("Subreddit name without the r/ prefix."),
      author: z.string().optional().describe("Reddit username without the u/ prefix."),
      after: when("Only comments after this"),
      before: when("Only comments before this"),
      limit: z.number().int().min(1).max(100).default(25).describe("Max comments, 1-100."),
      sort: z.enum(["desc", "asc"]).default("desc").describe("desc = newest first (default), asc = oldest first."),
      excerpt_chars: z.number().int().min(0).max(4000).default(600).describe("Characters of comment body per result."),
    },
    annotations: RO,
  }, guarded(getComments));
}
