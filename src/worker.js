import { renderSVG } from "uqr";
import { ROOMS, roomById, currentBooking } from "./rooms.js";
export { GameRoom } from "./room.js";
import { loadFeed } from "./tvfeed.js";

const json = (data, init = {}) => Response.json(data, { headers: { "cache-control": "no-store" }, ...init });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const ws = url.pathname.match(/^\/ws\/([a-z0-9-]{1,32})$/);
    if (ws) {
      if (!roomById(ws[1])) return new Response("Unknown room", { status: 404 });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(ws[1]));
      const fwd = new URL(req.url); fwd.searchParams.set("room", ws[1]);
      return stub.fetch(new Request(fwd, req));
    }
    if (url.pathname === "/api/rooms") {
      return json({ rooms: await Promise.all(ROOMS.map(async (r) => ({ ...r, booking: await currentBooking(env, r.id) }))) });
    }
    if (url.pathname === "/api/tv-feed") { // the TVs' bottom ticker (specials and upcoming events from the back office)
      const feed = await loadFeed(env);
      return Response.json({ items: feed.ticker.items }, { headers: { "cache-control": "public, max-age=60" } });
    }
    if (url.pathname === "/api/qr") {
      const d = url.searchParams.get("d") || "";
      // Only make codes for links back to this app, so the endpoint can't be used as a general QR service.
      let ok = false; try { ok = new URL(d).host === url.host && d.length < 300; } catch {}
      if (!ok) return new Response("Bad link", { status: 400 });
      const svg = renderSVG(d, { border: 2, ecc: "M", blackColor: "#13241a", whiteColor: "#ffffff" });
      return new Response(svg, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=3600" } });
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, { status: 404 });
    return env.ASSETS.fetch(req);
  },
};
