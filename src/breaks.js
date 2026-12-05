// GravCap Quickfire breaks (bar TVs only). The owner sets them in the back office ("TV ticker & breaks"): a break every N
// questions or every N minutes, and how long it lasts. Breaks alternate: a video commercial, then the Rewards Club ad, then
// the next video, and so on. With no video every break is the Rewards Club ad. A break only starts after a question's
// answer has been shown (never mid-question); the game pauses its question loop, then carries on with the next question.
// Party-room games never take breaks. Pure logic: `now` is passed in so tests can drive time.

const str = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const clamp = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
export const httpsUrl = (v) => { try { const u = new URL(String(v || "")); return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null; } catch { return null; } };

/** The feed's break settings and rewards ad, checked and clamped. Returns null when breaks are off. */
export function breakConfig(feed) {
  const b = feed?.breaks;
  if (!b || !b.enabled) return null;
  const mode = b.every_mode === "minutes" ? "minutes" : "questions";
  const r = feed.rewards || {};
  return {
    enabled: true, mode,
    every: mode === "minutes" ? clamp(b.every, 3, 60, 15) : clamp(b.every, 3, 50, 10),
    secs: clamp(b.secs, 10, 120, 30),
    videos: (Array.isArray(b.videos) ? b.videos : []).map((v) => ({ id: str(v?.id, 24), title: str(v?.title, 60), url: httpsUrl(v?.url), secs: Number(v?.secs) ? clamp(v.secs, 5, 180, 30) : 0, sound: !!v?.sound })).filter((v) => v.url).slice(0, 12),
    rewards: { headline: str(r.headline, 60) || "Join the GravCap Rewards Club", join_url: httpsUrl(r.join_url), benefits: (Array.isArray(r.benefits) ? r.benefits : []).map((x) => str(x, 90)).filter(Boolean).slice(0, 6) },
  };
}

export class BreakPlan {
  /** qr(url) -> SVG text for the Rewards Club join link (room.js passes uqr's renderSVG); cached per link. */
  constructor({ qr = null } = {}) { this.qr = qr; this.qrCache = new Map(); this.cfg = null; this.n = 0; this.videoIx = 0; this.sinceQ = 0; this.lastAt = null; }
  /** New settings from the back office. Turning breaks on starts the count fresh (no instant break). */
  setConfig(cfg, now) {
    const was = !!this.cfg;
    this.cfg = cfg || null;
    if (this.cfg && !was) { this.sinceQ = 0; this.lastAt = now; }
  }
  /** A Quickfire question finished (its answer was shown). */
  onQuestionDone(now) { this.sinceQ++; if (this.lastAt == null) this.lastAt = now; }
  due(now) {
    const c = this.cfg; if (!c) return false;
    return c.mode === "minutes" ? now - (this.lastAt ?? now) >= c.every * 60000 : this.sinceQ >= c.every;
  }
  qrFor(url) {
    if (!url || !this.qr) return null;
    if (!this.qrCache.has(url)) { try { this.qrCache.set(url, this.qr(url)); } catch { this.qrCache.set(url, null); } }
    return this.qrCache.get(url);
  }
  /** The next break if one is due now (and counts it), else null. Odd breaks are videos when there are any. */
  take(now) {
    if (!this.due(now)) return null;
    const c = this.cfg; this.n++;
    let b;
    if (c.videos.length && this.n % 2 === 1) {
      const v = c.videos[this.videoIx % c.videos.length]; this.videoIx++;
      b = { kind: "video", n: this.n, title: v.title, url: v.url, sound: v.sound, secs: v.secs || c.secs, loop: !v.secs };
    } else {
      b = { kind: "rewards", n: this.n, secs: c.secs, headline: c.rewards.headline, join_url: c.rewards.join_url, benefits: c.rewards.benefits, qr: this.qrFor(c.rewards.join_url) };
    }
    this.sinceQ = 0; this.lastAt = now + b.secs * 1000; // "every N minutes" counts from the end of this break
    return b;
  }
}
