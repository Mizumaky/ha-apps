// The four Reddit tools.
//
// search_posts runs on the local copy (db.js), filled in the background by ingest.js.
// get_thread, get_comments and find_subreddits ask the archive directly.

import { z } from "zod";
import { arcticGet, parseWhen, UpstreamError } from "./arctic.js";
import * as db from "./db.js";
import { nudge, minutesLeft } from "./ingest.js";

const DAY = 86400;
const FRESH_S = 36 * 3600;          // the archive's counts are placeholders before this
const POST_BODY_CHARS = 6000;       // get_thread post body cap
const DEFAULT_SINCE = "3y";
const FIRST_WAIT_MS = 20_000;       // how long a search waits for a newly added subreddit
const FIRST_COVER_S = 90 * DAY;     // ...to have at least this much copied
const BOTS = new Set(["AutoModerator"]);

const POST_FIELDS = "id,subreddit,title,author,created_utc,score,num_comments,url,link_flair_text,over_18";
const COMMENT_FIELDS = "id,link_id,parent_id,subreddit,author,created_utc,score,body";

// ---------- formatting ----------

const nowS = () => Math.floor(Date.now() / 1000);
const day = (utc) => new Date(utc * 1000).toISOString().slice(0, 10);
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const clip = (s, n) => {
  const t = oneLine(s);
  if (n <= 0) return "";
  return t.length <= n ? t : t.slice(0, n) + ` … (+${t.length - n} chars)`;
};
const stripPrefix = (id) => String(id).trim().replace(/^t[13]_/, "");
const subName = (s) => String(s).trim().replace(/^\/?r\//i, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const counts = (created, score, comments) =>
  nowS() - created < FRESH_S ? "new, counts pending" : `${comments ?? 0} comments | score ${score ?? 0}`;

function isExternalLink(url, sub) {
  if (!url) return false;
  if (/reddit\.com\/(r\/[^/]+\/comments|gallery)\//.test(url) || url.includes(`/r/${sub}/`)) return false;
  return !/^https?:\/\/(i|v|preview)\.redd\.it\//.test(url) && !/^https?:\/\/i\.imgur\.com\//.test(url);
}

function ok(text) { return { content: [{ type: "text", text }] }; }
function fail(e) {
  const msg = e instanceof UpstreamError ? e.message : `Unexpected error: ${e?.message || e}`;
  return { content: [{ type: "text", text: msg }], isError: true };
}
const guarded = (fn) => async (args) => { try { return await fn(args); } catch (e) { return fail(e); } };

// ---------- search_posts (local copy) ----------

/** Find the archive's spelling of a subreddit name, or null if it does not exist. */
async function canonicalName(name) {
  const subs = await arcticGet("/subreddits/search",
    { subreddit_prefix: name, limit: 10, fields: "display_name" });
  return subs.find((s) => s.display_name.toLowerCase() === name.toLowerCase())?.display_name ?? null;
}

function coverage(s, since) {
  const from = Math.max(s.oldest, s.target);
  const parts = [`r/${s.name}: copy covers ${day(from)} to now`];
  if (s.oldest > since) {
    const m = minutesLeft(s);
    parts.push(`; older posts back to ${day(since)} are still being copied (about ${m} min). Search again later for them.`);
  } else {
    parts.push(" (complete for this search).");
  }
  const gaps = JSON.parse(s.gaps || "[]");
  if (gaps.length) {
    const days = Math.round(gaps.reduce((n, [lo, hi]) => n + (hi - lo), 0) / DAY);
    parts.push(` ${days} day(s) the archive would not serve are missing.`);
  }
  return parts.join("");
}

async function searchPosts(a) {
  // Sessions opened before 3.0 still send the old names (subreddit, after, before).
  const subreddits = a.subreddits ?? (a.subreddit ? [a.subreddit] : []);
  if (!subreddits.length) throw new UpstreamError("bad_request", "Set `subreddits`.");
  const since = parseWhen(a.since ?? a.after ?? DEFAULT_SINCE);
  const until = parseWhen(a.until ?? a.before) ?? nowS();
  if (since >= until) throw new UpstreamError("bad_request", "`since` must be earlier than `until`.");
  const rank = a.rank ?? (a.query ? "relevance" : "new");
  const limit = a.limit ?? 15;

  // Make sure every subreddit is being copied.
  const keys = [], unknown = [], fresh = [];
  for (const raw of subreddits) {
    const name = subName(raw);
    let s = db.getSub(name);
    if (!s) {
      const canon = await canonicalName(name);
      if (!canon) { unknown.push(name); continue; }
      s = db.addSub(canon, since);
      fresh.push(s.key);
    } else {
      db.touchSub(s.key, since);
    }
    keys.push(s.key);
  }
  if (!keys.length) {
    throw new UpstreamError("bad_request", `No such subreddit: ${unknown.map((n) => "r/" + n).join(", ")}. Check names with find_subreddits.`);
  }
  nudge();

  // A subreddit seen for the first time: wait briefly so at least recent months are in.
  const want = Math.max(since, nowS() - FIRST_COVER_S);
  const deadline = Date.now() + FIRST_WAIT_MS;
  while (Date.now() < deadline && keys.some((k) => db.getSub(k).oldest > want)) await sleep(500);

  const { rows, total } = db.searchPosts({ subs: keys, query: a.query?.trim(), since, until, rank, limit });
  const subs = keys.map((k) => db.getSub(k));
  const notes = subs.map((s) => coverage(s, since));
  if (unknown.length) notes.push(`Not found, skipped: ${unknown.map((n) => "r/" + n).join(", ")}.`);
  if (fresh.length) notes.push("First search in " + fresh.map((k) => "r/" + db.getSub(k).name).join(", ") + ": the copy started just now and keeps filling in the background.");

  if (!rows.length) {
    return ok(`${a.query ? `No posts match "${a.query}"` : "No posts"} in the copied range.\n\n--- ${notes.join("\n")} ---`);
  }
  const list = rows.map((r) => {
    const lines = [`[${r.id}] r/${subs.find((s) => s.key === r.sub)?.name ?? r.sub} | ${day(r.created)} | ${counts(r.created, r.score, r.comments)}${r.flair ? ` | ${oneLine(r.flair)}` : ""}`,
      oneLine(r.title)];
    if (r.snip && r.snip.includes("«")) lines.push(`  ${oneLine(r.snip)}`);
    if (isExternalLink(r.url, r.sub)) lines.push(`  link: ${r.url}`);
    return lines.join("\n");
  }).join("\n\n");
  const head = total === null ? `${rows.length} post(s), ${rank === "comments" ? "most discussed" : "newest"} first.`
    : `${rows.length} of ${total} matching post(s), ranked by ${rank === "relevance" ? "relevance and discussion size" : rank === "comments" ? "comment count" : "date"}.`;
  return ok(`${list}\n\n--- ${head}\n${notes.join("\n")} ---`);
}

// ---------- get_thread ----------

/** Accept a bare id, a t3_ id, or a Reddit link (reddit.com/.../comments/<id>/..., redd.it/<id>). */
function postIdFrom(input) {
  const s = String(input).trim();
  const m = s.match(/\/comments\/([a-z0-9]+)/i) || s.match(/redd\.it\/([a-z0-9]+)/i);
  if (m) return m[1];
  if (/^https?:\/\//i.test(s) || s.includes("/")) {
    throw new UpstreamError("bad_request",
      `No post id in "${s}". Pass a link containing /comments/<id>/ (share links like /s/... can't be resolved here).`);
  }
  return stripPrefix(s);
}

async function getThread(a) {
  const id = postIdFrom(a.post_id);
  const maxChars = a.max_chars ?? 8000;
  const posts = await arcticGet("/posts/ids", { ids: id, fields: POST_FIELDS + ",selftext" });
  if (!posts.length) return ok(`No post with id ${id} in the archive.`);
  const p = posts[0];
  const fetched = await arcticGet("/comments/search", { link_id: id, limit: 100, sort: "asc", fields: COMMENT_FIELDS });
  const comments = fetched.filter((c) => !BOTS.has(c.author) && !/^\[(deleted|removed)\]$/.test(oneLine(c.body)));

  const head = [`r/${p.subreddit} | ${day(p.created_utc)} | ${counts(p.created_utc, p.score, p.num_comments)} | u/${p.author}`,
    oneLine(p.title), `https://reddit.com/r/${p.subreddit}/comments/${p.id}/`];
  if (isExternalLink(p.url, p.subreddit)) head.push(`link: ${p.url}`);
  const body = clip(p.selftext, POST_BODY_CHARS);

  // Rebuild the tree; best-scored branches first, so the char budget keeps the most useful part.
  const byId = new Map(comments.map((c) => [c.id, c]));
  const kids = new Map();
  const roots = [];
  for (const c of comments) {
    const parent = String(c.parent_id || "");
    if (parent.startsWith("t1_") && byId.has(parent.slice(3))) {
      const k = parent.slice(3);
      if (!kids.has(k)) kids.set(k, []);
      kids.get(k).push(c);
    } else roots.push(c);
  }
  const byScore = (x, y) => (y.score ?? 0) - (x.score ?? 0);
  const lines = [];
  let used = 0, shown = 0, cut = false;
  const walk = (c, depth) => {
    if (cut) return;
    const line = `${"  ".repeat(depth)}u/${c.author} (${c.score}): ${oneLine(c.body)}`;
    if (used + line.length > maxChars) { cut = true; return; }
    lines.push(line); used += line.length + 1; shown++;
    for (const k of (kids.get(c.id) || []).sort(byScore)) walk(k, depth + 1);
  };
  for (const r of roots.sort(byScore)) walk(r, 0);

  let footer = `--- ${shown} comment(s) shown, highest-scored branches first.`;
  if (cut) footer += ` ${comments.length - shown} more cut by max_chars=${maxChars}.`;
  if (fetched.length >= 100) footer += " The archive returns at most 100 comments per thread (the oldest 100).";
  footer += " ---";
  return ok([head.join("\n"), body, "--- COMMENTS ---", lines.join("\n") || "(no comments archived)", footer].filter(Boolean).join("\n\n"));
}

// ---------- get_comments (archive, month by month) ----------

async function getComments(a) {
  if (!a.subreddit && !a.author) throw new UpstreamError("bad_request", "Set `subreddit` or `author`.");
  const limit = a.limit ?? 25, excerpt = a.excerpt_chars ?? 400;
  const since = parseWhen(a.since ?? "1y"), until = parseWhen(a.until) ?? nowS();
  const base = { subreddit: a.subreddit && subName(a.subreddit), author: a.author?.replace(/^\/?u\//i, ""), sort: "desc", fields: COMMENT_FIELDS };
  const out = [], skipped = [];
  const deadline = Date.now() + 20_000;
  let hi = until; // everything from `hi` to `until` has been read
  while (hi > since && out.length < limit && Date.now() < deadline) {
    const lo = Math.max(since, hi - 30 * DAY);
    const need = limit - out.length;
    try {
      const got = await arcticGet("/comments/search", { ...base, after: lo, before: hi, limit: need }, { retryOn422: 1 });
      out.push(...got);
      hi = got.length >= need ? got[got.length - 1].created_utc : lo;
    } catch (e) {
      if (e.kind !== "search_timeout") throw e;
      skipped.push(`${day(lo)}–${day(hi)}`);
      hi = lo;
    }
  }
  const covered = `Covered ${day(hi)} to ${day(until)}.` +
    (skipped.length ? ` The archive timed out on: ${skipped.join(", ")}.` : "") +
    (hi > since ? ` For older comments, call again with until=${hi}.` : "");
  if (!out.length) return ok(`No comments found.\n\n--- ${covered} ---`);
  const text = out.slice(0, limit).map((c) => {
    const kind = String(c.parent_id).startsWith("t3_") ? "top-level" : "reply";
    return `[${c.id}] r/${c.subreddit} | ${day(c.created_utc)} | score ${c.score} | u/${c.author} | on post ${stripPrefix(c.link_id)} (${kind})\n${clip(c.body, excerpt)}`;
  }).join("\n\n");
  return ok(`${text}\n\n--- ${Math.min(out.length, limit)} comment(s), newest first. ${covered} ---`);
}

// ---------- find_subreddits ----------

async function findSubreddits(a) {
  const subs = await arcticGet("/subreddits/search", {
    subreddit_prefix: subName(a.prefix), min_subscribers: a.min_subscribers, limit: a.limit ?? 10,
    fields: "display_name,subscribers,public_description,over18",
  });
  if (!subs.length) return ok(`No subreddit names start with "${a.prefix}".`);
  const size = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
  return ok(subs.map((s) => {
    const copied = db.getSub(s.display_name) ? " | copied locally" : "";
    return `r/${s.display_name} — ${size(Number(s.subscribers ?? 0))} subscribers${s.over18 ? " | NSFW" : ""}${copied}` +
      (s.public_description ? `\n  ${clip(s.public_description, 160)}` : "");
  }).join("\n"));
}

// ---------- registration ----------

const when = (what) => z.string().optional().describe(`${what}: ISO date (2026-06-01), epoch seconds, or relative: 7d, 3w, 6mo, 2y.`);
const RO = { readOnlyHint: true, openWorldHint: true };

export function registerTools(server) {
  server.registerTool("find_subreddits", {
    description:
      "Find subreddits whose NAME starts with a prefix, largest first. A literal name-prefix match, not a topic search: " +
      "'cook' finds r/Cooking and r/cookware but not r/AskCulinary, so try a few word stems.",
    inputSchema: {
      prefix: z.string().min(1).describe("Start of the subreddit name, case-insensitive ('photo', not 'photography tips')."),
      min_subscribers: z.number().int().min(0).optional().describe("Drop smaller subreddits; 10000 filters out dead ones."),
      limit: z.number().int().min(1).max(50).default(10).describe("Max results."),
    },
    annotations: RO,
  }, guarded(findSubreddits));

  server.registerTool("search_posts", {
    description:
      "Search posts in 1–5 subreddits at once, ranked. Runs on a local copy of each subreddit, so it is fast and reaches " +
      "back 3 years by default.\n\n" +
      "- `query` matches whole words in title, body and flair, with plural/verb forms ('pad' finds 'pads'). All words must " +
      "match; use \"exact phrase\", OR, -exclude, prefix*. Without `query` it lists posts (newest or most discussed).\n" +
      "- rank: relevance (default with a query; text match weighted by discussion size), comments (most discussed " +
      "first: best for finding the main threads on a topic), new.\n" +
      "- A subreddit searched for the first time starts copying then; the result says how far back the copy reaches. " +
      "Small subreddits are complete within seconds; very busy ones take up to about half an hour for 3 years, newest first.\n" +
      "- Results show title, counts and a snippet around the match. Read promising threads with get_thread.",
    inputSchema: {
      subreddits: z.array(z.string().min(1)).min(1).max(5).optional().describe("Subreddit names, without r/. Check spelling with find_subreddits."),
      subreddit: z.string().optional().describe("Deprecated: one subreddit. Use `subreddits`."),
      after: z.string().optional().describe("Deprecated alias of `since`."),
      before: z.string().optional().describe("Deprecated alias of `until`."),
      query: z.string().optional().describe("Words to match. Omit to list posts."),
      rank: z.enum(["relevance", "comments", "new"]).optional().describe("Default: relevance with a query, new without."),
      since: when("Only posts after this (default 3y)"),
      until: when("Only posts before this"),
      limit: z.number().int().min(1).max(50).default(15).describe("Max posts."),
    },
    annotations: RO,
  }, guarded(searchPosts));

  server.registerTool("get_thread", {
    description:
      "Read one post in full with its comments, given a post id from search_posts or a Reddit link. Comments are " +
      "indented by reply depth, highest-scored branches first; bot and deleted comments are left out.",
    inputSchema: {
      post_id: z.string().min(1).describe("Post id (1wbgdch, with or without t3_) or a link containing /comments/<id>/."),
      max_chars: z.number().int().min(500).max(40000).default(8000).describe("Character budget for the comments."),
    },
    annotations: RO,
  }, guarded(getThread));

  server.registerTool("get_comments", {
    description:
      "List recent comments by a user or in a subreddit, newest first, straight from the archive. For a user's history " +
      "or the feel of a subreddit's current discussion; it has no text search (use search_posts, then get_thread).",
    inputSchema: {
      author: z.string().optional().describe("Reddit username without u/."),
      subreddit: z.string().optional().describe("Subreddit name without r/."),
      since: when("Only comments after this (default 1y)"),
      until: when("Only comments before this"),
      limit: z.number().int().min(1).max(100).default(25).describe("Max comments."),
      excerpt_chars: z.number().int().min(0).max(4000).default(400).describe("Characters of each comment."),
    },
    annotations: RO,
  }, guarded(getComments));
}
