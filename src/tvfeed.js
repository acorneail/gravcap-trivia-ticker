// The back office's TV feed (GET <back office>/api/public/tv-feed): ticker items (today's specials, upcoming events), the
// Quickfire break settings and the Rewards Club ad. Cached for a minute per Worker instance. If the back office can't be
// reached the last good copy is kept; with none, the feed is empty, so the ticker hides and Quickfire takes no breaks.
import { httpsUrl } from "./breaks.js";

export const FEED_TTL_MS = 60_000;
export const EMPTY_FEED = Object.freeze({ ticker: { items: [] }, breaks: null, rewards: null });
const str = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const KINDS = ["drink", "food", "special", "event"];

/** TV_FEED_URL, or the back office's feed when only BACKOFFICE_URL is set, or "" (no feed). */
const localUrl = (v) => { try { const u = new URL(String(v || "")); return u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname) ? u.toString() : null; } catch { return null; } }; // local testing only
export function feedUrl(env) {
  const direct = httpsUrl(env.TV_FEED_URL) || localUrl(env.TV_FEED_URL); if (direct) return direct;
  const base = httpsUrl(env.BACKOFFICE_URL); return base ? base.replace(/\/$/, "") + "/api/public/tv-feed" : "";
}

/** Keep only what the TVs need, with sane lengths, whatever the back office sends. */
export function cleanFeed(j) {
  const items = (Array.isArray(j?.ticker?.items) ? j.ticker.items : []).slice(0, 24)
    .map((i) => ({ kind: KINDS.includes(i?.kind) ? i.kind : "special", title: str(i?.title, 60), price: str(i?.price, 24), when: str(i?.when, 40), tag: str(i?.tag, 12) }))
    .filter((i) => i.title);
  return { ticker: { items }, breaks: j?.breaks && typeof j.breaks === "object" ? j.breaks : null, rewards: j?.rewards && typeof j.rewards === "object" ? j.rewards : null };
}

let cache = null; // { url, at, feed }
export function resetFeedCache() { cache = null; }

export async function loadFeed(env, { now = Date.now(), fetcher = fetch, force = false } = {}) {
  const url = feedUrl(env);
  if (!url) return EMPTY_FEED;
  if (!force && cache && cache.url === url && now - cache.at < FEED_TTL_MS) return cache.feed;
  try {
    const headers = { accept: "application/json" };
    const signal = AbortSignal.timeout(4000);
    // Prefer the BACKOFFICE service binding: a Worker fetch() to another *.workers.dev URL on this
    // account does not reach the back office (live, that call returned 404 and the ticker stayed empty).
    // A custom fetcher (tests, local) still wins when one is passed.
    const res = await (fetcher === fetch && env.BACKOFFICE?.fetch
      ? env.BACKOFFICE.fetch(new Request(url, { headers, signal }))
      : fetcher(url, { headers, signal, cf: { cacheTtl: 60, cacheEverything: true } }));
    if (!res.ok) throw new Error(`feed ${res.status}`);
    const feed = cleanFeed(await res.json());
    cache = { url, at: now, feed };
    return feed;
  } catch (e) {
    console.error("tv feed unavailable", e && e.message);
    // Keep the last good copy (or nothing) and try again in 15 seconds rather than on every call.
    cache = { url, at: now - FEED_TTL_MS + 15_000, feed: cache && cache.url === url ? cache.feed : EMPTY_FEED };
    return cache.feed;
  }
}
