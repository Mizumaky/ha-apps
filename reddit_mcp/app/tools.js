// The four Reddit tools. Names and parameters match the Cloudflare Worker version,
// so existing chats and prompts keep working.

import { z } from "zod";
import { arcticGet, parseWhen, UpstreamError } from "./arctic.js";

const FRESH_WINDOW_S = 36 * 3600; // engagement numbers are placeholders before this
const POST_BODY_CHARS = 6000;     // get_thread post body cap

// Window walking (see walkWindows). The archive times out on open-ended or long date
// ranges but answers closed one-month windows, so every listing is asked in those.
const WINDOW_S = 30 * 86400;      // size of one closed window
const MIN_WINDOW_S = 2 * 86400;   // a window that still times out at this size is skipped
const DEFAULT_REACH = "3y";       // how far back a search goes when `after` is not set
const TIME_BUDGET_MS = Number(process.env.TIME_BUDGET_MS) || 35_000; // then stop and hand back a cursor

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

function ok(text) { return { content: [{ type: "text", text }] }; }
function fail(e) {
  const msg = e instanceof UpstreamError ? e.message : `Unexpected error: ${e?.message || e}`;
  return { content: [{ type: "text", text: msg }], isError: true };
}
const guarded = (fn) => async (args) => { try { return await fn(args); } catch (e) { return fail(e); } };

// ---------- window walking (shared by search_posts and get_comments) ----------

const isTimeout = (e) => e instanceof UpstreamError && e.kind === "search_timeout";

/**
 * Resolve the date range a listing covers. Without `after` it reaches back DEFAULT_REACH.
 * Returns epoch seconds { lo, hi, defaulted }.
 */
function resolveRange(afterIn, beforeIn) {
  const hi = parseWhen(beforeIn) ?? Math.floor(Date.now() / 1000);
  const given = parseWhen(afterIn);
  const lo = given ?? parseWhen(DEFAULT_REACH);
  if (lo >= hi) throw new UpstreamError("bad_request", "`after` must be earlier than `before`.");
  return { lo, hi, defaulted: given === undefined };
}

/**
 * Walk [lo, hi] in closed windows, newest first (desc) or oldest first (asc), until
 * `limit` items are found, the range is done, or the time budget runs out.
 *
 * fetchWindow(w, need, deadline) asks one window and returns
 *   { items, scanned?, localScan?, queryFailed?, remaining?: [lo, hi], outOfTime? }
 * where `remaining` is the part of the window it could not cover because the archive
 * timed out (or the deadline hit, with outOfTime). The walker splits a timed-out
 * remainder in half and retries; below MIN_WINDOW_S it records it as skipped.
 */
async function walkWindows({ lo, hi, sort, limit, fetchWindow }) {
  const deadline = Date.now() + TIME_BUDGET_MS;
  const desc = sort !== "asc";
  const queue = [];
  if (desc) for (let h = hi; h > lo; h -= WINDOW_S) queue.push({ lo: Math.max(lo, h - WINDOW_S), hi: h });
  else for (let l = lo; l < hi; l += WINDOW_S) queue.push({ lo: l, hi: Math.min(hi, l + WINDOW_S) });

  const items = [], seen = new Set(), skipped = [];
  const st = { windows: 0, localScans: 0, scanned: 0, queryFails: 0, querySuccesses: 0 };
  let frontier = desc ? hi : lo; // everything between the start edge and here is covered
  let stopped = null;            // "limit" | "time" | null (range finished)

  while (queue.length) {
    if (items.length >= limit) { stopped = "limit"; break; }
    if (Date.now() > deadline) { stopped = "time"; break; }
    const w = queue.shift();
    // If the text query keeps timing out with no success, stop trying it: it costs a
    // request per window and the local scan finds the same posts.
    const skipQuery = w.noQuery || (st.queryFails >= 2 && st.querySuccesses === 0);
    const r = await fetchWindow({ ...w, skipQuery }, limit - items.length, deadline);
    st.windows++;
    if (r.localScan) st.localScans++;
    if (r.queryFailed) st.queryFails++;
    else if (r.queryTried) st.querySuccesses++;
    st.scanned += r.scanned ?? 0;
    for (const it of r.items) if (!seen.has(it.id)) { seen.add(it.id); items.push(it); }

    if (items.length >= limit) {
      frontier = items[items.length - 1].created_utc;
      stopped = "limit";
      break;
    }
    if (!r.remaining) { frontier = desc ? w.lo : w.hi; continue; }

    const [rLo, rHi] = r.remaining;
    frontier = desc ? rHi : rLo; // covered up to the start of the remainder
    if (r.outOfTime) { stopped = "time"; break; }
    if (rHi - rLo > MIN_WINDOW_S) {
      const mid = Math.floor((rLo + rHi) / 2);
      const halves = [{ lo: rLo, hi: mid, noQuery: true }, { lo: mid, hi: rHi, noQuery: true }];
      queue.unshift(...(desc ? halves.reverse() : halves));
    } else {
      skipped.push([rLo, rHi]);
      frontier = desc ? rLo : rHi;
    }
  }
  if (!queue.length && !stopped) frontier = desc ? lo : hi;
  return { items: items.slice(0, limit), frontier, stopped, skipped, ...st };
}

/** One line describing what a walk covered and how to continue. */
function coverageNote(range, sort, walk, noun) {
  const desc = sort !== "asc";
  const from = desc ? walk.frontier : range.lo, to = desc ? range.hi : walk.frontier;
  const parts = [`Searched ${day(from)} to ${day(to)}${range.defaulted && (!walk.stopped || !desc) ? ` (default reach: last ${DEFAULT_REACH.replace("y", " years")}; set \`after\` to go further back)` : ""}.`];
  if (walk.localScans) {
    parts.push(`The archive's text search timed out in ${walk.localScans} of ${walk.windows} windows, so those were read post by post (${walk.scanned} posts) and matched here.`);
  }
  if (walk.skipped.length) {
    const list = walk.skipped.map(([a, b]) => `${day(a)}–${day(b)}`).join(", ");
    parts.push(`Not searched because the archive timed out even on small windows: ${list}.`);
  }
  if (walk.stopped) {
    const why = walk.stopped === "time" ? "Stopped early to stay within the time budget." : `Stopped at ${walk.items.length} ${noun}.`;
    const cursor = desc ? `before=${walk.frontier}` : `after=${walk.frontier}`;
    const rest = desc ? `older ${noun}` : `later ${noun}`;
    parts.push(`${why} For ${rest}, call again with the same arguments and ${cursor}.`);
  } else {
    parts.push(walk.skipped.length ? "Apart from those, that covers the whole range." : "That covers the whole range.");
  }
  return parts.join(" ");
}

// ---------- search_posts ----------

function postsFetcher({ subreddit, author, query, sort, fields }) {
  const scanFields = POST_FIELDS + ",selftext";
  const needle = query?.toLowerCase();
  const matches = (p) => (String(p.title ?? "") + "\n" + String(p.selftext ?? "")).toLowerCase().includes(needle);

  return async (w, need, deadline) => {
    const base = { subreddit, author, sort };

    if (!query) {
      try {
        return { items: await arcticGet("/posts/search", { ...base, after: w.lo, before: w.hi, limit: need, fields }, { retryOn422: 0 }) };
      } catch (e) {
        if (isTimeout(e)) return { items: [], remaining: [w.lo, w.hi] };
        throw e;
      }
    }

    let queryFailed = false;
    if (!w.skipQuery) {
      try {
        const items = await arcticGet("/posts/search",
          { ...base, query, after: w.lo, before: w.hi, limit: need, fields }, { retryOn422: 0 });
        return { items, queryTried: true };
      } catch (e) {
        if (!isTimeout(e)) throw e;
        queryFailed = true;
      }
    }

    // Text search timed out (or was skipped): read the window's posts and match here.
    const found = [];
    let cLo = w.lo, cHi = w.hi, scanned = 0;
    for (;;) {
      if (Date.now() > deadline) return { items: found, scanned, localScan: true, queryFailed, remaining: [cLo, cHi], outOfTime: true };
      let page;
      try {
        page = await arcticGet("/posts/search",
          { ...base, after: cLo, before: cHi, limit: 100, fields: scanFields }, { retryOn422: 0 });
      } catch (e) {
        if (isTimeout(e)) return { items: found, scanned, localScan: true, queryFailed, remaining: [cLo, cHi] };
        throw e;
      }
      for (const p of page) {
        scanned++;
        if (matches(p)) {
          found.push(p);
          if (found.length >= need) return { items: found, scanned, localScan: true, queryFailed };
        }
      }
      if (page.length < 100) return { items: found, scanned, localScan: true, queryFailed };
      const last = page[page.length - 1].created_utc;
      if (sort === "asc") cLo = last; else cHi = last;
    }
  };
}

async function searchPosts(a) {
  if (!a.subreddit && !a.author) throw new UpstreamError("bad_request", "Set `subreddit` or `author`.");
  const subreddit = a.subreddit?.replace(/^\/?r\//i, "");
  const author = a.author?.replace(/^\/?u\//i, "");
  const range = resolveRange(a.after, a.before);
  const limit = a.limit ?? 25, sort = a.sort ?? "desc", excerpt = a.excerpt_chars ?? 500;
  const fields = POST_FIELDS + (excerpt > 0 ? ",selftext" : "");

  const walk = await walkWindows({
    lo: range.lo, hi: range.hi, sort, limit,
    fetchWindow: postsFetcher({ subreddit, author, query: a.query, sort, fields }),
  });
  const note = coverageNote(range, sort, walk, "posts");
  if (!walk.items.length) {
    return ok(`${a.query ? `No posts contain "${a.query}"` : "No posts found"} for these filters.\n\n--- ${note} ---`);
  }
  const what = a.query ? ` containing "${a.query}"` : "";
  return ok(`${renderPostList(walk.items, excerpt)}\n\n--- ${walk.items.length} post(s)${what}. ${note} ---`);
}

// ---------- get_thread ----------

/**
 * Accept a bare id, a t3_ id, or a Reddit link (reddit.com/.../comments/<id>/..., redd.it/<id>),
 * so links found by web search can be passed straight in.
 */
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
  const base = {
    subreddit: a.subreddit?.replace(/^\/?r\//i, ""), author: a.author?.replace(/^\/?u\//i, ""),
    sort, fields: COMMENT_FIELDS,
  };
  const range = resolveRange(a.after, a.before);
  const walk = await walkWindows({
    lo: range.lo, hi: range.hi, sort, limit,
    fetchWindow: async (w, need) => {
      try {
        return { items: await arcticGet("/comments/search", { ...base, after: w.lo, before: w.hi, limit: need }, { retryOn422: 0 }) };
      } catch (e) {
        if (isTimeout(e)) return { items: [], remaining: [w.lo, w.hi] };
        throw e;
      }
    },
  });
  const note = coverageNote(range, sort, walk, "comments");
  if (!walk.items.length) return ok(`No comments found for these filters.\n\n--- ${note} ---`);
  const text = walk.items.map((c) => {
    const kind = String(c.parent_id).startsWith("t3_") ? "top-level" : "reply";
    return `[${c.id}] r/${c.subreddit} | ${day(c.created_utc)} | score ${c.score} | u/${c.author} | on post ${stripPrefix(c.link_id)} (${kind})\n${clip(c.body, excerpt)}`;
  }).join("\n\n");
  return ok(`${text}\n\n--- ${walk.items.length} comment(s). ${note} ---`);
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
      "- Without `after`, a search reaches back 3 years. The tool walks the range in month-sized windows by itself " +
      "(the archive times out on long ranges), so do not narrow dates just to avoid timeouts. Where the archive's text " +
      "search times out, the tool reads that window post by post and matches locally.\n" +
      "- Every result ends with the date range actually searched. If it stopped early (time budget or `limit`), it gives " +
      "a before/after value to continue from.\n" +
      "- For finding discussions across ALL of Reddit or ranked by relevance, use web search (site:reddit.com) instead " +
      "and pass the resulting links to get_thread.\n" +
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
      "Fetch one post in full plus its comment tree, given a post id from search_posts or a Reddit link (e.g. one found " +
      "by web search). Comments are indented by reply depth. If the post has more comments than `max_comments`, you get " +
      "a page of them rather than the top-voted ones — the archive cannot sort by score.",
    inputSchema: {
      post_id: z.string().min(1).describe("Reddit post id (1wbgdch, with or without t3_) or a link containing /comments/<id>/."),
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
      "mention a term. To find discussion of a topic, use search_posts and then get_thread. Without `after`, it reaches " +
      "back 3 years, walking month-sized windows like search_posts.",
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
