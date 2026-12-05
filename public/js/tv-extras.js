// TV add-ons that sit around the game: the bottom ticker (today's specials and upcoming events from the back office) and the
// GravCap Quickfire break screens (owner video commercial, or the Rewards Club ad with a QR code). Kept apart from tv.js so
// it merges cleanly with other TV work; tv.js only calls the four exports below.
import { $, esc, secondsLeft } from "./common.js";

const ICON = { drink: "🍺", food: "🍔", special: "⭐", event: "📅" };
const POLL_MS = 120_000, SPEED = 110; // ticker scroll speed, stage pixels per second
let tickerSig = "";

/** Start the ticker: fetch /api/tv-feed now and every 2 minutes. Nothing to show = no strip at all. */
export function initTicker(stage) {
  const el = document.createElement("div"); el.className = "tk hidden"; el.setAttribute("aria-label", "Specials and upcoming events");
  el.innerHTML = `<div class="tk-badge"><img src="/assets/gravcap-logo.webp" alt=""><span>At GravCap</span></div><div class="tk-view"><div class="tk-track"></div></div>`;
  stage.appendChild(el);
  const load = async () => {
    try { const r = await fetch("/api/tv-feed", { cache: "no-store" }); if (!r.ok) throw 0; showTicker(stage, el, (await r.json()).items || []); }
    catch { /* keep what's showing; try again next time */ }
  };
  load(); setInterval(load, POLL_MS);
  window.__tickerSet = (items) => showTicker(stage, el, items); // QA hook
}
function showTicker(stage, el, items) {
  const sig = JSON.stringify(items); if (sig === tickerSig) return; tickerSig = sig;
  const on = items.length > 0;
  el.classList.toggle("hidden", !on); stage.classList.toggle("has-ticker", on);
  if (!on) return;
  const specials = items.filter((i) => i.kind !== "event"), events = items.filter((i) => i.kind === "event");
  const item = (i) => `<span class="tk-it"><b>${ICON[i.kind] || "⭐"} ${esc(i.title)}</b>${i.price ? `<em>${esc(i.price)}</em>` : ""}${i.when ? `<small>${esc(i.when)}</small>` : ""}${i.tag ? `<i>${esc(i.tag)}</i>` : ""}</span>`;
  const group = (label, list) => (list.length ? `<span class="tk-lbl">${label}</span>${list.map(item).join('<span class="tk-dot"></span>')}` : "");
  const once = `<span class="tk-run">${group("Today's specials", specials)}${group("Coming up", events)}</span>`;
  const track = el.querySelector(".tk-track"); track.innerHTML = once + once; // two copies so the loop is seamless
  requestAnimationFrame(() => { const w = track.firstElementChild.offsetWidth; track.style.setProperty("--tk-w", `${w}px`); track.style.animationDuration = `${Math.max(20, w / SPEED)}s`; });
}

// ---------------- Quickfire breaks ----------------
const brkKey = (b) => `${b.n}|${b.kind}|${b.url || ""}`;
/** True while the same break video is already on screen: tv.js leaves it alone so it keeps playing. */
export function breakKeep(S) {
  if (S.phase !== "break" || !S.brk || S.brk.kind !== "video") return false;
  return !!document.querySelector(`[data-brk="${CSS.escape(brkKey(S.brk))}"]`);
}
export function breakHtml(S) {
  const b = S.brk;
  const left = `<span class="brk-left" data-brk-left>${secondsLeft(S) ?? b.secs}</span>`;
  if (b.kind === "video") {
    return `<div class="brk brk-video" data-brk="${esc(brkKey(b))}"><video id="brkv" src="${esc(b.url)}" playsinline muted preload="auto"${b.loop ? " loop" : ""}></video><div class="brk-fallback"><img src="/assets/gravcap-logo.webp" alt=""><b>Quick break</b></div><div class="brk-tag"><span>Quick break</span>Trivia's back in ${left}s</div></div>`;
  }
  const qr = b.qr ? `<div class="brk-qr"><div class="qf-code"><i class="k tl"></i><i class="k tr"></i><i class="k bl"></i><i class="k br"></i>${b.qr}</div><b>Scan to join</b><span>Free · takes 30 seconds</span></div>` : `<div class="brk-qr noqr"><b>Ask your server</b><span>Join with just your phone number</span></div>`;
  return `<div class="brk brk-rw" data-brk="${esc(brkKey(b))}"><div class="panel brk-card"><div class="brk-l"><div class="kicker">Quick break · trivia's back in ${left}s</div><h1>${esc(b.headline)}</h1><ul class="brk-ben">${(b.benefits || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>${qr}</div></div>`;
}
/** After tv.js put a break on screen: start the video (with sound only when the owner asked and the TV allows it). */
export function startBreak(S, { spectate = false } = {}) {
  if (S.phase !== "break" || !S.brk) return;
  const v = $("#brkv"); if (!v) return;
  const card = v.closest(".brk");
  v.addEventListener("error", () => card.classList.add("failed"));
  v.addEventListener("playing", () => card.classList.add("playing"));
  if (S.brk.sound && !spectate) { v.muted = false; v.play().catch(() => { v.muted = true; v.play().catch(() => card.classList.add("failed")); }); }
  else { v.muted = true; v.play().catch(() => card.classList.add("failed")); }
}
setInterval(() => { const S = window.__trivia?.(); if (!S || S.phase !== "break") return; const n = secondsLeft(S); document.querySelectorAll("[data-brk-left]").forEach((e) => { e.textContent = n ?? ""; }); }, 250);
