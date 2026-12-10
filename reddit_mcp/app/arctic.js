// Arctic Shift API client: rate-limit aware fetching and date parsing.
//
// Upstream behaviour this relies on:
// - Every response carries x-ratelimit-reset (seconds); the window is one minute.
//   429 = rate limited. (verified 2026-10-16)
// - 422 {"error":"Timeout. Maybe slow down a bit"} = the archive gave up. Keyword
//   search (`query`) gets it on most subreddits; plain listings get it on open-ended
//   or long date ranges, and sometimes even on a one-day window of a busy subreddit.
//   Closed windows of up to a month mostly work, 100 posts per request; limit=auto
//   also returned 100. (checked 2026-12-10) This is why ingest.js copies listings and
//   search happens locally (db.js).
// - Unknown parameters return 400.

export const ARCTIC_BASE = (process.env.ARCTIC_BASE || "https://arctic-shift.photon-reddit.com/api").replace(/\/$/, "");
const USER_AGENT = "reddit-mcp-ha/3.0 (personal research tool)";
const REQUEST_TIMEOUT_MS = 25_000;
const MIN_SPACING_MS = 150; // never fire upstream calls back to back
const MAX_WAIT_FOR_RESET_S = 20; // wait out a 429 only if the reset is this close

export class UpstreamError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind; // "rate_limit" | "search_timeout" | "bad_request" | "unavailable"
    Object.assign(this, extra);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.floor(Math.random() * 400);

// One request at a time, spaced out. A single user on a Pi does not need
// parallelism, and serialising makes rate-limit handling predictable.
// Live requests from a session count as `pending`; the background copier waits
// for them (waitForIdle) so a session never queues behind it for long.
let queue = Promise.resolve();
let lastCallAt = 0;
let blockedUntil = 0; // set after a 429; calls before this time fail fast
let pending = 0;

function serial(fn, live) {
  if (live) pending++;
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return live ? run.finally(() => { pending--; }) : run;
}

export async function waitForIdle() {
  while (pending > 0) await sleep(250);
}

/** Seconds until a 429 block lifts, or 0. */
export const blockedFor = () => Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000));

async function rawGet(path, params) {
  const url = new URL(ARCTIC_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const wait = lastCallAt + MIN_SPACING_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON error page */ }
    const resetS = Number(res.headers.get("x-ratelimit-reset"));
    return { status: res.status, body, text, resetS: Number.isFinite(resetS) ? resetS : null };
  } catch (e) {
    return { status: 0, body: null, text: String(e?.name === "AbortError" ? "request timed out" : e), resetS: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET an Arctic Shift endpoint and return its `data`.
 * @param {string} path e.g. "/posts/search"
 * @param {object} params query parameters; undefined values are dropped
 * @param {{retryOn422?: number, live?: boolean}} opts retries for a 422 (default 2);
 *   live=false marks background work, which yields to live requests.
 */
export function arcticGet(path, params, { retryOn422 = 2, live = true } = {}) {
  return serial(async () => {
    if (Date.now() < blockedUntil) {
      const s = Math.ceil((blockedUntil - Date.now()) / 1000);
      throw new UpstreamError("rate_limit", rateLimitMessage(s), { resetS: s });
    }
    let n422 = 0, n429 = 0, nFail = 0;
    for (;;) {
      const r = await rawGet(path, params);
      if (r.status === 200 && r.body && "data" in r.body) return r.body.data;

      if (r.status === 429) {
        const reset = r.resetS ?? 60;
        if (n429 < 2 && reset <= MAX_WAIT_FOR_RESET_S) { n429++; await sleep(jitter((reset + 1) * 1000)); continue; }
        blockedUntil = Date.now() + reset * 1000;
        throw new UpstreamError("rate_limit", rateLimitMessage(reset), { resetS: reset });
      }
      if (r.status === 422) {
        if (n422 < retryOn422) { n422++; await sleep(jitter(1500 * n422)); continue; }
        throw new UpstreamError("search_timeout",
          "Arctic Shift timed out on this request (HTTP 422 \"Timeout\"). This is not a rate limit, " +
          "and repeating the same request rarely helps.");
      }
      if (r.status >= 400 && r.status < 500) {
        const msg = r.body?.error || r.text.slice(0, 300);
        throw new UpstreamError("bad_request", `Arctic Shift rejected the request (HTTP ${r.status}): ${msg}`);
      }
      // 5xx, network error, timeout
      if (nFail < 3) { nFail++; await sleep(jitter(1000 * 2 ** nFail)); continue; }
      throw new UpstreamError("unavailable",
        `Arctic Shift is unreachable or failing (${r.status ? "HTTP " + r.status : r.text}). Try again in a few minutes.`);
    }
  }, live);
}

function rateLimitMessage(s) {
  return `Arctic Shift rate limit hit (HTTP 429). It resets in about ${s}s; calls before then will fail. ` +
    `Wait that long, then continue with fewer calls.`;
}

/**
 * Accepts ISO dates (2026-06-01), epoch seconds, or relative shorthand (7d, 3w, 6mo, 2y).
 * Returns epoch seconds, or undefined when the input is empty.
 */
export function parseWhen(input) {
  if (input === undefined || input === null || String(input).trim() === "") return undefined;
  const s = String(input).trim();
  if (/^\d{9,11}$/.test(s)) return Number(s);
  const rel = s.match(/^(\d+)\s*(h|d|w|mo|y)$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = { h: 3600, d: 86400, w: 7 * 86400, mo: 30 * 86400, y: 365 * 86400 }[rel[2].toLowerCase()];
    return Math.floor(Date.now() / 1000) - n * unit;
  }
  const t = Date.parse(s);
  if (!Number.isNaN(t)) return Math.floor(t / 1000);
  throw new UpstreamError("bad_request", `Could not read the date "${s}". Use 2026-06-01, epoch seconds, or 7d / 3w / 6mo / 2y.`);
}
