// Background copier: keeps the local copy (db.js) of every searched subreddit filled.
//
// For each subreddit it does two things, one archive request per step:
// - top-up: fetch posts newer than the copy, and re-fetch the last few days so comment
//   counts (placeholders on fresh posts) become real. Hourly while the subreddit is in use.
// - backfill: walk backwards from the oldest copied post to the target (3 years by
//   default), in closed windows of up to 30 days, 100 posts per request.
// Requests are paced, yield to live session requests, and subreddits needing backfill
// take turns, so a busy subreddit cannot starve a small one. If the archive times out
// (HTTP 422), the window shrinks; a one-day window that keeps failing is skipped and
// recorded as a gap. Progress is stored in the database, so a restart just resumes.

import { arcticGet, waitForIdle, blockedFor, UpstreamError } from "./arctic.js";
import * as db from "./db.js";

const DAY = 86400;
const MAX_SPAN = 30 * DAY;
const MIN_SPAN = DAY;
const REFRESH_S = 3 * DAY;          // top-up re-fetches this much recent history
const TOPUP_EVERY_S = 3600;
const KEEP_FRESH_FOR_S = 60 * DAY;  // top up subreddits used within this
const PACE_MS = Number(process.env.INGEST_PACE_MS) || 700;
const FIELDS = "id,subreddit,title,selftext,author,created_utc,score,num_comments,url,link_flair_text,over_18";

const nowS = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const span = new Map();       // key -> current window size (shrinks on 422)
const strikes = new Map();    // key -> 422s in a row at MIN_SPAN
const topupAt = new Map();    // key -> cursor of an unfinished top-up
let turn = 0;                 // round-robin pointer for backfill
let wakeUp = null;
const timing = { n: 0, ms: 0 };

/** Ask the copier to look for work now (a session just added a subreddit). */
export function nudge() { wakeUp?.(); }

function idle(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    wakeUp = () => { clearTimeout(t); r(); };
  }).finally(() => { wakeUp = null; });
}

function nextJob() {
  const now = nowS();
  const subs = db.allSubs();
  const due = subs
    .filter((s) => now - s.last_used < KEEP_FRESH_FOR_S && (s.last_topup ?? 0) < now - TOPUP_EVERY_S)
    .sort((a, b) => b.last_used - a.last_used);
  if (due.length) return { kind: "topup", sub: due[0] };
  const back = subs.filter((s) => s.oldest > s.target).sort((a, b) => a.key.localeCompare(b.key));
  if (back.length) return { kind: "backfill", sub: back[turn++ % back.length] };
  return null;
}

/** One closed-window listing. Returns rows, or null after handling a 422. */
async function fetchWindow(s, lo, hi, sort) {
  const t0 = Date.now();
  try {
    const rows = await arcticGet("/posts/search",
      { subreddit: s.name, after: lo, before: hi, sort, limit: 100, fields: FIELDS },
      { retryOn422: 0, live: false });
    timing.n++; timing.ms += Date.now() - t0 + PACE_MS;
    span.set(s.key, Math.min(MAX_SPAN, (span.get(s.key) ?? MAX_SPAN) * 2));
    strikes.delete(s.key);
    return rows;
  } catch (e) {
    if (!(e instanceof UpstreamError) || e.kind !== "search_timeout") throw e;
    const cur = span.get(s.key) ?? MAX_SPAN;
    if (cur > MIN_SPAN) { span.set(s.key, Math.max(MIN_SPAN, Math.floor(cur / 2))); return null; }
    const n = (strikes.get(s.key) ?? 0) + 1;
    strikes.set(s.key, n);
    if (n < 3) { await sleep(3000); return null; }
    strikes.delete(s.key);
    return "skip";
  }
}

async function topup(s) {
  const now = nowS();
  let cur = topupAt.get(s.key) ?? Math.max(s.oldest, s.newest - REFRESH_S);
  if (cur >= now - 60) { topupAt.delete(s.key); db.updateSub(s.key, { newest: now, last_topup: now }); return; }
  const hi = Math.min(now, cur + (span.get(s.key) ?? MAX_SPAN));
  const rows = await fetchWindow(s, cur, hi, "asc");
  if (rows === null) return;
  if (rows === "skip") { db.addGap(s.key, cur, hi); cur = hi; }
  else {
    db.upsertPosts(rows);
    cur = rows.length >= 100 ? Math.max(cur + 1, rows[rows.length - 1].created_utc - 1) : hi;
  }
  if (cur >= now - 60) { topupAt.delete(s.key); db.updateSub(s.key, { newest: now, last_topup: now }); }
  else { topupAt.set(s.key, cur); db.updateSub(s.key, { newest: Math.max(s.newest, cur) }); }
}

async function backfill(s) {
  const hi = s.oldest;
  const lo = Math.max(s.target, hi - (span.get(s.key) ?? MAX_SPAN));
  const rows = await fetchWindow(s, lo, hi, "desc");
  if (rows === null) return;
  if (rows === "skip") { db.addGap(s.key, lo, hi); db.updateSub(s.key, { oldest: lo }); return; }
  db.upsertPosts(rows);
  const oldest = rows.length >= 100 ? Math.min(hi - 1, rows[rows.length - 1].created_utc + 1) : lo;
  db.updateSub(s.key, { oldest });
}

export async function runIngest() {
  for (;;) {
    try {
      const job = nextJob();
      if (!job) { await idle(5 * 60_000); continue; }
      await waitForIdle();
      const blocked = blockedFor();
      if (blocked) { await sleep((blocked + 1) * 1000); continue; }
      await (job.kind === "topup" ? topup(job.sub) : backfill(job.sub));
      await sleep(PACE_MS);
    } catch (e) {
      const wait = e?.kind === "rate_limit" ? ((e.resetS ?? 60) + 1) * 1000 : 60_000;
      console.error(`ingest: ${e?.message || e}; pausing ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
}

/** Rough minutes left to finish a subreddit's backfill, from its density so far. */
export function minutesLeft(s) {
  if (s.oldest <= s.target) return 0;
  const coveredDays = Math.max(1, (s.newest - s.oldest) / DAY);
  const perDay = db.postCount(s.key) / coveredDays;
  const leftDays = (s.oldest - s.target) / DAY;
  const requests = Math.max(leftDays / 30, (leftDays * perDay) / 100);
  const perRequest = timing.n ? timing.ms / timing.n : 1500;
  const busy = Math.max(1, db.allSubs().filter((x) => x.oldest > x.target).length); // turns are shared
  return Math.ceil((requests * perRequest * busy) / 60_000);
}
