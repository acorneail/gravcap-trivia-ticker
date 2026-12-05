import { DurableObject } from "cloudflare:workers";
import { renderSVG } from "uqr";
import { Game, FORMATS, ROOM_FORMATS, GENRES, poolCounts } from "./engine.js";
import { roomById, currentBooking } from "./rooms.js";
import bundled from "../data/questions.json";
import { loadBank, clipCount, BANK_TTL_MS } from "./bank.js";
import { BreakPlan, breakConfig } from "./breaks.js";
import { loadFeed } from "./tvfeed.js";

const CODE_LETTERS = "ABCDEFGHJKMNPQRTUVWXYZ"; // no I, L, O, S to avoid mix-ups
const randCode = (n, set = CODE_LETTERS) => { const b = new Uint8Array(n); crypto.getRandomValues(b); return [...b].map((x) => set[x % set.length]).join(""); };
const metaFor = (bank) => ({ formats: ROOM_FORMATS.map((id) => ({ id, ...FORMATS[id] })), genres: GENRES, counts: poolCounts(bank), clips: clipCount(bank) });

// One Durable Object per screen/room. Holds the live game in memory and talks to TVs and phones over WebSockets.
export class GameRoom extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.conns = new Set(); this.game = null; this.timer = null; this.ctrlPids = new Set(); }

  async init(roomId) {
    const room = roomById(roomId);
    const booking = room.kind === "room" ? await currentBooking(this.env, roomId) : null;
    const loaded = await loadBank(this.env, bundled, null); this.bankInfo = { ...loaded, at: Date.now() };
    this.meta = metaFor(loaded.bank);
    // Host clips play on the bar TV only when BAR_HOST_VIDEOS=1; in a room only when the renter ticks the box in setup.
    this.game = new Game({ kind: room.kind, bank: loaded.bank, roomId, booking, code: room.kind === "room" ? randCode(4) : null, reward: this.env.REWARD_LABEL || "", hostVideos: room.kind === "bar" && String(this.env.BAR_HOST_VIDEOS || "") === "1" });
    this.joinToken = room.kind === "room" ? randCode(6, "abcdefghjkmnpqrstuvwxyz23456789") : "bar";
    this.ctrlPids = new Set();
    if (room.kind === "bar") { this.breakPlan = new BreakPlan({ qr: (u) => renderSVG(u, { border: 2, ecc: "M", blackColor: "#13241a", whiteColor: "#ffffff" }) }); this.game.breakPlan = this.breakPlan; await this.refreshBreaks(); } // Quickfire breaks (bar only)
  }

  /** Quickfire break settings from the back office's TV feed (cached a minute). Failing quietly keeps the last good settings. */
  async refreshBreaks() {
    if (!this.breakPlan) return;
    try { this.breakPlan.setConfig(breakConfig(await loadFeed(this.env)), Date.now()); } catch (e) { console.error("breaks refresh", e && e.message); }
  }

  async fetch(req) {
    const url = new URL(req.url); const roomId = url.searchParams.get("room");
    if (!this.game) await this.init(roomId);
    if (req.headers.get("Upgrade") !== "websocket") return Response.json({ room: roomId, phase: this.game.phase, players: this.game.players.size });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const conn = { ws: server, role: null, pid: null, ctrl: false, host: false };
    this.conns.add(conn);
    server.addEventListener("message", (e) => this.onMessage(conn, e.data).catch((err) => { console.error(err); this.send(conn, { t: "error", msg: "Something went wrong." }); }));
    const gone = () => this.onClose(conn); server.addEventListener("close", gone); server.addEventListener("error", gone);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Re-read the approved bank (at most every 15 minutes, or right away when forced). The next question uses it. */
  async refreshBank(force = false) {
    if (!this.game || this.refreshing || (!force && Date.now() - this.bankInfo.at < BANK_TTL_MS)) return;
    this.refreshing = true;
    try {
      const r = await loadBank(this.env, bundled, this.bankInfo); this.bankInfo = { ...r, at: Date.now() };
      if (r.bank !== this.game.bank) { this.game.bank = r.bank; this.game.decks = {}; this.meta = metaFor(r.bank); }
    } finally { this.refreshing = false; }
  }

  send(conn, msg) { try { conn.ws.send(JSON.stringify(msg)); } catch { /* closed */ } }

  async onMessage(conn, raw) {
    if (typeof raw !== "string" || raw.length > 4000) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    const g = this.game, now = Date.now(); let res = null;
    const canRun = conn.host || conn.ctrl;
    if (conn.role === "spectator" && m.t !== "hello") return;
    switch (m.t) {
      case "hello": {
        // "spectator" = a read-only mirror of the TV (the back office's Live TV screens view). It gets the same picture as the TV,
        // never starts the bar game, and everything it sends after hello is ignored, so it can't change anything.
        conn.role = m.role === "tv" ? "tv" : m.role === "spectator" ? "spectator" : "player";
        if (conn.role === "player" && typeof m.pid === "string" && /^[a-z0-9-]{8,40}$/i.test(m.pid)) {
          conn.pid = m.pid;
          if (this.ctrlPids.has(m.pid)) conn.ctrl = true;
          if (g.players.has(m.pid)) g.setConnected(m.pid, true);
        }
        this.send(conn, { t: "meta", ...this.meta, room: roomById(g.roomId), joinOk: g.kind === "bar" || m.j === this.joinToken || conn.ctrl });
        g.ensureBarRunning(now); // any role: a bar that has not started yet must not leave a phone or mirror staring at an empty card
        break;
      }
      case "join": {
        if (!conn.pid) return this.send(conn, { t: "error", msg: "Reload the page and try again." });
        if (g.kind === "room" && m.j !== this.joinToken && !conn.ctrl && !g.players.has(conn.pid)) return this.send(conn, { t: "error", msg: "Scan the QR code on the room TV to join." });
        res = g.join(conn.pid, m.name, m.team, now); break;
      }
      case "claim": {
        if (g.kind !== "room") return;
        if (String(m.code || "").trim().toUpperCase() !== g.code) return this.send(conn, { t: "error", msg: "That code doesn't match the one on the TV." });
        conn.ctrl = true; if (conn.pid) this.ctrlPids.add(conn.pid); res = { ok: true }; break;
      }
      case "hostLogin": {
        if (g.kind !== "room") return;
        if (!this.env.HOST_PIN || String(m.pin || "") !== String(this.env.HOST_PIN)) return this.send(conn, { t: "error", msg: "Wrong host PIN." });
        conn.host = true; g.hostPresent = true; g.manual = true; res = { ok: true }; break;
      }
      case "setup": if (!canRun) return; res = g.configure(m.config || {}); break;
      case "start": if (!canRun) return; if (g.kind === "room") await this.refreshBank(true); res = g.start(now); break;
      case "requestHost": if (!conn.ctrl) return; g.hostRequested = !!m.on; break;
      case "renameTeam": if (!canRun) return; g.renameTeam(m.i, m.name); break;
      case "answer": if (!conn.pid) return; res = g.answer(conn.pid, m.v, now); if (res.result) this.send(conn, { t: "guess", ...res }); break;
      case "pick": res = g.pickCell(conn.pid, m.cat, m.row, now, false, conn.host); break;
      case "lifeline": res = g.lifeline(conn.pid, m.kind); break;
      case "bank": res = g.bankIt(conn.pid); break;
      case "host": {
        // Renters can run their own game (pause, next, skip, reset). Score changes are host-only.
        const renterOk = ["pause", "next", "skip", "reset", "endRound"].includes(m.action) && !g.hostPresent;
        if (!(conn.host || (conn.ctrl && renterOk))) return this.send(conn, { t: "error", msg: "Only the host can do that." });
        res = g.hostAction(m.action, m.arg, now); break;
      }
      case "newBooking": { // host: fresh code + join link for the next party
        if (!conn.host) return; const b = await currentBooking(this.env, g.roomId); g.booking = b; g.code = randCode(4); this.joinToken = randCode(6, "abcdefghjkmnpqrstuvwxyz23456789");
        this.ctrlPids.clear(); for (const c of this.conns) c.ctrl = false; g.players.clear(); g.config = null; g.teams = []; g.hostRequested = false; g.resetToSetup(); break;
      }
      case "ping": return this.send(conn, { t: "pong", now });
      default: return;
    }
    if (res?.error) this.send(conn, { t: "error", msg: res.error });
    this.broadcast(); this.schedule();
  }

  onClose(conn) {
    if (!this.conns.delete(conn)) return;
    const g = this.game;
    if (conn.pid && ![...this.conns].some((c) => c.pid === conn.pid)) g.setConnected(conn.pid, false);
    if (conn.host && ![...this.conns].some((c) => c.host)) { g.hostPresent = false; if (g.manual) g.hostAction("auto", true, Date.now()); }
    if (!this.conns.size) { clearTimeout(this.timer); this.timer = null; return; }
    this.broadcast(); this.schedule();
  }

  viewFor(conn, now, tv) {
    const g = this.game;
    if (conn.role === "tv" || conn.role === "spectator") return tv;
    const v = conn.host ? { ...g.hostView(now), ...(conn.pid ? { you: g.playerView(conn.pid, now).you } : {}) } : g.playerView(conn.pid, now);
    v.role = { ctrl: conn.ctrl, host: conn.host };
    if (conn.ctrl || conn.host) v.code = g.code;
    return v;
  }
  broadcast() {
    const now = Date.now(); const g = this.game;
    const tv = { ...g.tvView(now), joinToken: this.joinToken };
    for (const c of this.conns) if (c.role) this.send(c, { t: "state", s: this.viewFor(c, now, tv) });
  }
  schedule() {
    clearTimeout(this.timer); this.timer = null;
    const d = this.game.deadline; if (!d || !this.conns.size) return;
    this.timer = setTimeout(() => { this.timer = null; if (this.game.tick(Date.now())) this.broadcast(); if (this.game.kind === "bar") { this.refreshBank().catch(() => {}); this.refreshBreaks(); } this.schedule(); }, Math.max(0, d - Date.now()) + 25);
  }
}
