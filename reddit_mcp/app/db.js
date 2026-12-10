// Local copy of the subreddits sessions search, with full-text search (SQLite FTS5).
//
// Why a local copy: Arctic Shift's own keyword search times out on most subreddits
// (checked 2026-12-10: 45 of 46 windows across three subreddits), and it cannot rank.
// Plain listings of closed date windows do work, 100 posts per request. So ingest.js
// copies post titles, bodies and counts here once, keeps them topped up, and every
// search runs locally: ranked, whole-word, instant, across several subreddits at once.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.DATA_DIR || "/data";
const BODY_CHARS = 1500; // enough of a post body to match on and to show a snippet

let db;

export function openDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(path.join(DATA_DIR, "reddit.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS posts (
      rowid INTEGER PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      sub TEXT NOT NULL,          -- lowercase subreddit name
      created INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      author TEXT,
      score INTEGER,
      comments INTEGER,
      flair TEXT,
      url TEXT,
      nsfw INTEGER
    );
    CREATE INDEX IF NOT EXISTS posts_sub_created ON posts (sub, created);
    CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
      title, body, flair, content = 'posts', content_rowid = 'rowid',
      tokenize = 'porter unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS posts_ai AFTER INSERT ON posts BEGIN
      INSERT INTO posts_fts (rowid, title, body, flair) VALUES (new.rowid, new.title, new.body, new.flair);
    END;
    CREATE TRIGGER IF NOT EXISTS posts_au AFTER UPDATE OF title, body, flair ON posts BEGIN
      INSERT INTO posts_fts (posts_fts, rowid, title, body, flair) VALUES ('delete', old.rowid, old.title, old.body, old.flair);
      INSERT INTO posts_fts (rowid, title, body, flair) VALUES (new.rowid, new.title, new.body, new.flair);
    END;
    -- One row per subreddit being copied. Coverage is the span [oldest, newest] fully copied.
    CREATE TABLE IF NOT EXISTS subs (
      key TEXT PRIMARY KEY,       -- lowercase name
      name TEXT NOT NULL,         -- display name as Arctic Shift spells it
      added INTEGER NOT NULL,
      last_used INTEGER NOT NULL,
      oldest INTEGER,             -- copied back to here (epoch s)
      newest INTEGER,             -- copied up to here
      target INTEGER NOT NULL,    -- backfill goal (epoch s)
      last_topup INTEGER,
      gaps TEXT DEFAULT '[]'      -- JSON [[lo,hi],...] windows the archive would not serve
    );
  `);
  return db;
}

// ---------- subreddits ----------

export const getSub = (key) => db.prepare("SELECT * FROM subs WHERE key = ?").get(key.toLowerCase());
export const allSubs = () => db.prepare("SELECT * FROM subs").all();

export function addSub(name, target) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`INSERT INTO subs (key, name, added, last_used, oldest, newest, target)
              VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO NOTHING`)
    .run(name.toLowerCase(), name, now, now, now, now, target);
  return getSub(name);
}

export function touchSub(key, target) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare("UPDATE subs SET last_used = ?, target = MIN(target, ?) WHERE key = ?").run(now, target, key);
}

export function updateSub(key, fields) {
  const cols = Object.keys(fields);
  db.prepare(`UPDATE subs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE key = ?`)
    .run(...cols.map((c) => fields[c]), key);
}

export function addGap(key, lo, hi) {
  const s = getSub(key);
  const gaps = JSON.parse(s.gaps || "[]");
  gaps.push([lo, hi]);
  updateSub(key, { gaps: JSON.stringify(gaps) });
}

export const postCount = (key) => db.prepare("SELECT COUNT(*) n FROM posts WHERE sub = ?").get(key).n;

// ---------- posts ----------

let upsertStmt;
export function upsertPosts(rows) {
  upsertStmt ??= db.prepare(`
    INSERT INTO posts (id, sub, created, title, body, author, score, comments, flair, url, nsfw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET score = excluded.score, comments = excluded.comments,
      flair = excluded.flair, title = excluded.title, body = excluded.body`);
  db.exec("BEGIN");
  try {
    for (const p of rows) {
      upsertStmt.run(p.id, String(p.subreddit).toLowerCase(), p.created_utc, String(p.title ?? ""),
        String(p.selftext ?? "").slice(0, BODY_CHARS), p.author ?? null, p.score ?? null,
        p.num_comments ?? null, p.link_flair_text ?? null, p.url ?? null, p.over_18 ? 1 : 0);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

/**
 * Turn what a model types into a safe FTS5 query.
 * Supports: words (all must match), "exact phrases", OR, -exclude, prefix*.
 */
export function toFtsQuery(q) {
  const parts = [];
  const re = /(-?)"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(q))) {
    if (m[2] !== undefined) {
      const phrase = `"${m[2].replace(/"/g, "")}"`;
      parts.push(m[1] ? `NOT ${phrase}` : phrase);
      continue;
    }
    let w = m[3];
    if (w === "OR" || w === "|") { parts.push("OR"); continue; }
    const neg = w.startsWith("-") && w.length > 1;
    if (neg) w = w.slice(1);
    const prefix = w.endsWith("*");
    w = w.replace(/[^\p{L}\p{N}_]+/gu, " ").trim();
    if (!w) continue;
    const term = w.split(/\s+/).length > 1 ? `"${w}"` : `"${w}"${prefix ? "*" : ""}`;
    parts.push(neg ? `NOT ${term}` : term);
  }
  // FTS5 wants NOT as a binary operator and no dangling OR.
  const out = [];
  for (const p of parts) {
    if (p === "OR" && (!out.length || out[out.length - 1] === "OR")) continue;
    if (p.startsWith("NOT ") && !out.length) continue; // a lone exclusion can't stand first
    out.push(p);
  }
  while (out[out.length - 1] === "OR") out.pop();
  return out.join(" ");
}

/**
 * Search the local copy. Returns { rows, total } (total = all matches; null when browsing).
 * @param {{subs: string[], query?: string, since: number, until: number, rank: string, limit: number}} o
 */
export function searchPosts({ subs, query, since, until, rank, limit }) {
  const ph = subs.map(() => "?").join(",");
  if (!query) {
    const order = rank === "comments" ? "comments DESC" : "created DESC";
    const rows = db.prepare(`SELECT *, NULL AS snip FROM posts WHERE sub IN (${ph}) AND created BETWEEN ? AND ?
                       ORDER BY ${order} LIMIT ?`).all(...subs, since, until, limit);
    return { rows, total: null };
  }
  const fts = toFtsQuery(query);
  if (!fts) return { rows: [], total: 0 };
  // The unary + keeps SQLite from driving this query from the (sub, created) index, which
  // re-runs the text match for every post of the subreddit: 30 s instead of 20 ms on 120k posts.
  const where = `posts_fts MATCH ? AND +p.sub IN (${ph}) AND +p.created BETWEEN ? AND ?`;
  const args = [fts, ...subs, since, until];
  const total = db.prepare(`SELECT COUNT(*) n FROM posts_fts JOIN posts p ON p.rowid = posts_fts.rowid WHERE ${where}`)
    .get(...args).n;
  const cols = `p.*, bm25(posts_fts, 3.0, 1.0, 1.0) AS rel, snippet(posts_fts, 1, '«', '»', '…', 14) AS snip`;
  const from = `FROM posts_fts JOIN posts p ON p.rowid = posts_fts.rowid WHERE ${where}`;
  if (rank === "new" || rank === "comments") {
    const order = rank === "new" ? "p.created DESC" : "p.comments DESC";
    return { rows: db.prepare(`SELECT ${cols} ${from} ORDER BY ${order} LIMIT ?`).all(...args, limit), total };
  }
  // relevance: the 400 best text matches, re-ranked with discussion size
  // (rel is negative; more negative = better; a thread with 100 comments counts ~3.3x).
  const rows = db.prepare(`SELECT ${cols} ${from} ORDER BY rel LIMIT 400`).all(...args);
  const score = (r) => r.rel * (1 + 0.35 * Math.log2(1 + (r.comments ?? 0)));
  return { rows: rows.sort((a, b) => score(a) - score(b)).slice(0, limit), total };
}
