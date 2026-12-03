// Jomy Johnson site: static pages from ./preview, plus a small API for the studio dashboard.
// Storage: one SQLite-backed Durable Object (free plan, no D1/KV/R2 to create by hand).
// Login: the password is the Worker secret ADMIN_PASSWORD (set in the Cloudflare dashboard, never in git).
import { DurableObject } from "cloudflare:workers";

export class Store extends DurableObject {
  async get(k) { return (await this.ctx.storage.get(k)) ?? null; }
  async put(k, v) { await this.ctx.storage.put(k, v); }
  async del(k) { await this.ctx.storage.delete(k); }
  async list(prefix) { return [...(await this.ctx.storage.list({ prefix })).values()]; }
  /* order numbers JJ-1001, JJ-1002, ... */
  async nextId() { const n = ((await this.ctx.storage.get("orderseq")) || 1000) + 1; await this.ctx.storage.put("orderseq", n); return "JJ-" + n; }
  /* new orders per IP: at most 10 an hour */
  async orderTry(ip) {
    const k = "ord:" + ip, now = Date.now();
    let r = (await this.ctx.storage.get(k)) || { n: 0, t: now };
    if (now - r.t > 3600e3) r = { n: 0, t: now };
    r.n++; await this.ctx.storage.put(k, r);
    return r.n <= 10;
  }
  /* login attempts per IP: at most 8 wrong tries in 15 minutes */
  async tries(ip, failed) {
    const k = "fail:" + ip, now = Date.now();
    let r = (await this.ctx.storage.get(k)) || { n: 0, t: now };
    if (now - r.t > 15 * 60e3) r = { n: 0, t: now };
    if (failed) { r.n++; await this.ctx.storage.put(k, r); }
    return r.n;
  }
}

const enc = new TextEncoder();
const json = (o, status = 200, h = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...h } });
const store = env => env.STORE.get(env.STORE.idFromName("site"));
const DAY = 86400;

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret + "|studio-session"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, c => ({ "+": "-", "/": "_", "=": "" }[c]));
}
async function sameText(a, b) {
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}
async function authed(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const m = /(?:^|;\s*)studio=([^;]+)/.exec(req.headers.get("cookie") || "");
  if (!m) return false;
  const [exp, sig] = m[1].split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return sameText(sig, await hmac(env.ADMIN_PASSWORD, exp));
}

/* ---------- checking what the dashboard sends ---------- */
const KINDS = ["Oil", "Watercolour", "Drawing"], STATUS = ["available", "sold", "study"];
const str = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const num = (v, lo, hi) => typeof v === "number" && isFinite(v) && v >= lo && v <= hi;
const NAME = /^[a-z0-9][a-z0-9-]{0,79}$/;
function cleanArt(d) {
  if (!d || !Array.isArray(d.works) || d.works.length > 300 || !Array.isArray(d.prints) || !d.prints.length || d.prints.length > 6) return null;
  if (!num(d.shipping, 0, 100000)) return null;
  const seen = new Set(), works = [];
  for (const w of d.works) {
    if (!w || !NAME.test(w.slug || "") || seen.has(w.slug)) return null;
    seen.add(w.slug);
    if (!str(w.title, 120) || !str(w.medium, 120) || !KINDS.includes(w.kind) || !STATUS.includes(w.status)) return null;
    if (!Number.isInteger(w.year) || w.year < 1900 || w.year > 2100) return null;
    if (!Array.isArray(w.cm) || w.cm.length !== 2 || !w.cm.every(c => num(c, 1, 1000))) return null;
    if (!(w.price === null || (Number.isInteger(w.price) && w.price >= 0 && w.price <= 1e8))) return null;
    if (w.status === "available" && w.price === null) return null;
    const o = { slug: w.slug, title: w.title.trim(), medium: w.medium.trim(), year: w.year, kind: w.kind, cm: w.cm, price: w.price, status: w.status, prints: !!w.prints };
    if (typeof w.edge === "string" && HEX.test(w.edge)) o.edge = w.edge;
    /* frame: no fcolor = auto (dark shade of the painting's own ground); ftex missing = the site default */
    if (w.fcolor !== undefined) { if (!HEX.test(w.fcolor)) return null; o.fcolor = w.fcolor; }
    if (w.ftex !== undefined) { if (!TEX.includes(w.ftex)) return null; o.ftex = w.ftex; }
    if (w.fstyle !== undefined) { if (!["gilt", "bronze"].includes(w.fstyle)) return null; o.fstyle = w.fstyle; } /* carved photographed frames */
    if (w.img !== undefined) { if (!NAME.test(w.img)) return null; o.img = w.img; }
    o.detail = !!w.detail;
    works.push(o);
  }
  const prints = [];
  for (const p of d.prints) {
    if (!p || !str(p.name, 40) || !num(p.long, 5, 300) || !Number.isInteger(p.price) || p.price < 0 || p.price > 1e7) return null;
    prints.push({ name: p.name.trim(), long: p.long, price: p.price });
  }
  const out = { works, prints, shipping: Math.round(d.shipping) };
  if (d.site !== undefined) { const site = cleanSite(d.site, seen); if (!site) return null; out.site = site; }
  return out;
}
/* site settings edited in the studio: home wall, frames, About text, payment details */
const HEX = /^#[0-9a-f]{6}$/i, TEX = ["linen", "primed", "plain"], BLOCKS = ["bio", "approach", "cv"];
const UPI = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z0-9]{2,64}$/;
const opt = (v, max) => v === "" || str(v, max);
const link = v => v === "" || (typeof v === "string" && v.length <= 300 && /^https:\/\/[^\s<>"']+$/.test(v));
/* Real payments stay OFF until orders are saved and Ritik gives the word (26 Nov 2026). Only this line turns them on. */
const ALLOW_LIVE_PAY = true; /* switched on 3 Dec 2026 on Ritik's word, together with saved orders */
function cleanSite(s, slugs) {
  if (!s || typeof s !== "object") return null;
  const o = {};
  if (!Array.isArray(s.home) || s.home.length !== 7 || new Set(s.home).size !== 7 || !s.home.every(h => slugs.has(h))) return null;
  o.home = s.home.slice();
  if (!s.frame || !TEX.includes(s.frame.tex)) return null;
  o.frame = { tex: s.frame.tex };
  const a = s.about;
  if (!a || !str(a.name, 40) || !Array.isArray(a.bio) || a.bio.length < 1 || a.bio.length > 2 || !a.bio.every(p => str(p, 420))) return null;
  if (!a.approach || !str(a.approach.title, 40) || !Array.isArray(a.approach.items) || a.approach.items.length < 1 || a.approach.items.length > 3) return null;
  if (!a.approach.items.every(i => i && str(i.t, 30) && str(i.d, 170))) return null;
  if (!Array.isArray(a.cv) || a.cv.length > 5 || !a.cv.every(r => r && str(r.k, 16) && str(r.v, 110))) return null;
  if (!Array.isArray(a.order) || a.order.length !== 3 || !BLOCKS.every(b => a.order.includes(b))) return null;
  o.about = { name: a.name.trim(), bio: a.bio.map(p => p.trim()), approach: { title: a.approach.title.trim(), items: a.approach.items.map(i => ({ t: i.t.trim(), d: i.d.trim() })) },
    cv: a.cv.map(r => ({ k: r.k.trim(), v: r.v.trim() })), order: a.order.slice() };
  const p = s.pay;
  if (!p || !(p.upi === "" || (typeof p.upi === "string" && UPI.test(p.upi))) || !opt(p.payee, 60) || !(p.qr === "" || (typeof p.qr === "string" && NAME.test(p.qr)))) return null;
  if (!Array.isArray(p.methods) || p.methods.length > 3 || !p.methods.every(m => m && str(m.name, 40) && opt(m.text, 200) && link(m.url))) return null;
  o.pay = { upi: p.upi, payee: p.payee.trim(), qr: p.qr, methods: p.methods.map(m => ({ name: m.name.trim(), text: m.text.trim(), url: m.url })), live: ALLOW_LIVE_PAY };
  return o;
}
function imgType(buf) {
  const b = new Uint8Array(buf.slice(0, 12));
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  return null;
}

/* a buyer's order: prices always come from the saved art, never from the browser */
const OPEN = ["awaiting", "claimed"], HOLD = 24 * 3600e3;
async function makeOrder(b, s, art) {
  const by = b && b.buyer;
  if (!by || !str(by.name, 80) || typeof by.phone !== "string" || !/^[0-9 +]{10,14}$/.test(by.phone) || typeof by.email !== "string" || !/^[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[a-z]{2,}$/i.test(by.email.trim())
    || !str(by.addr, 300) || !str(by.city, 60) || typeof by.pin !== "string" || !/^[0-9]{6}$/.test(by.pin)) return { error: "Please check your name, phone, email and address." };
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) return { error: "Your cart is empty." };
  const open = (await s.list("order:")).filter(o => OPEN.includes(o.status) && Date.now() - o.at < HOLD);
  const items = [], origs = new Set();
  for (const it of b.items) {
    const w = it && art.works.find(x => x.slug === it.slug);
    if (!w) return { error: "A work in your cart is no longer on the site. Please remove it." };
    if (it.type === "original") {
      if (w.status !== "available" || !Number.isInteger(w.price)) return { error: `"${w.title}" is no longer for sale. Please remove it.` };
      if (origs.has(w.slug)) continue;
      if (open.some(o => o.items.some(x => x.type === "original" && x.slug === w.slug))) return { error: `Someone is paying for "${w.title}" right now. It is held for them for 24 hours.` };
      origs.add(w.slug); items.push({ type: "original", slug: w.slug, title: w.title, label: "Original", price: w.price });
    } else if (it.type === "print") {
      const pr = w.prints && art.prints.find(x => x.name === it.size);
      if (!pr) return { error: `That print size of "${w.title}" is not sold any more. Please remove it.` };
      items.push({ type: "print", slug: w.slug, title: w.title, label: "Print, " + pr.name, price: pr.price });
    } else return { error: "Something in your cart is not right." };
  }
  const sub = items.reduce((t, x) => t + x.price, 0), shipping = art.shipping;
  return { id: await s.nextId(), at: Date.now(), status: "awaiting", items, sub, shipping, total: sub + shipping, utr: "",
    buyer: { name: by.name.trim(), phone: by.phone.trim(), email: by.email.trim(), addr: by.addr.trim(), city: by.city.trim(), pin: by.pin } };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname, M = req.method;
    /* the saved art, or the starting seed when nothing has been saved yet */
    const artOf = async s => (await s.get("art")) || (await (await env.ASSETS.fetch(new Request(url.origin + "/data/seed.json"))).json());

    /* uploaded pictures: /img/<name>.webp when no file of that name is in ./preview */
    const im = /^\/img\/([a-z0-9-]{1,80})\.webp$/.exec(p);
    if (im && (M === "GET" || M === "HEAD")) {
      const v = await store(env).get("img:" + im[1]);
      if (!v) return new Response("Not found", { status: 404 });
      return new Response(M === "HEAD" ? null : v.buf, { headers: { "content-type": v.type, "cache-control": "public, max-age=31536000, immutable" } });
    }

    if (!p.startsWith("/api/")) return env.ASSETS.fetch(req);

    if (p === "/api/art" && M === "GET") {
      let d = await artOf(store(env));
      if (d.site && d.site.pay) d = { ...d, site: { ...d.site, pay: { ...d.site.pay, live: ALLOW_LIVE_PAY } } };
      /* payment details are not shown to visitors until real payments are switched on */
      if (d.site && d.site.pay && !d.site.pay.live && !(await authed(req, env))) d = { ...d, site: { ...d.site, pay: { live: false, methods: [] } } };
      return json(d);
    }
    if (p === "/api/me" && M === "GET") return json({ ok: await authed(req, env), ready: !!env.ADMIN_PASSWORD });

    /* everything below changes something: same-site only */
    if (M !== "GET" && req.headers.get("x-studio") !== "1") return json({ error: "Bad request" }, 400);

    if (p === "/api/login" && M === "POST") {
      if (!env.ADMIN_PASSWORD) return json({ error: "The studio password is not set yet." }, 503);
      const ip = req.headers.get("cf-connecting-ip") || "x", s = store(env);
      if ((await s.tries(ip, false)) >= 8) return json({ error: "Too many tries. Wait 15 minutes." }, 429);
      let body = {};
      try { body = await req.json(); } catch (e) {}
      const ok = typeof body.password === "string" && body.password.length <= 200 && (await sameText(body.password, env.ADMIN_PASSWORD));
      if (!ok) { await s.tries(ip, true); return json({ error: "That password is not right." }, 401); }
      const exp = String(Math.floor(Date.now() / 1000) + 30 * DAY);
      return json({ ok: true }, 200, { "set-cookie": `studio=${exp}.${await hmac(env.ADMIN_PASSWORD, exp)}; Max-Age=${30 * DAY}; Path=/; HttpOnly; Secure; SameSite=Strict` });
    }
    if (p === "/api/logout" && M === "POST")
      return json({ ok: true }, 200, { "set-cookie": "studio=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict" });

    /* ---------- buyer orders ---------- */
    if (p === "/api/order" && M === "POST") {
      if (!ALLOW_LIVE_PAY) return json({ error: "Orders are not open yet." }, 503);
      const s = store(env);
      if (!(await s.orderTry(req.headers.get("cf-connecting-ip") || "x"))) return json({ error: "Too many orders. Try again in an hour." }, 429);
      let b = {};
      try { b = await req.json(); } catch (e) {}
      const r = await makeOrder(b, s, await artOf(s));
      if (r.error) return json({ error: r.error }, 400);
      await s.put("order:" + r.id, r);
      return json({ id: r.id, total: r.total });
    }
    const paid = /^\/api\/order\/(JJ-\d{4,7})\/paid$/.exec(p);
    if (paid && M === "POST") {
      let b = {};
      try { b = await req.json(); } catch (e) {}
      const s = store(env), o = await s.get("order:" + paid[1]);
      if (!o || typeof b.email !== "string" || b.email.trim().toLowerCase() !== o.buyer.email.toLowerCase()) return json({ error: "That order was not found." }, 404);
      if (typeof b.utr !== "string" || !/^[0-9]{12}$/.test(b.utr)) return json({ error: "The UPI reference has 12 digits." }, 400);
      if (o.status !== "awaiting" && o.status !== "claimed") return json({ error: "This order is already closed." }, 409);
      o.utr = b.utr; o.status = "claimed"; o.claimedAt = Date.now();
      await s.put("order:" + o.id, o);
      return json({ ok: true });
    }

    if (!(await authed(req, env))) return json({ error: "Please log in again." }, 401);

    if (p === "/api/orders" && M === "GET") {
      const all = await store(env).list("order:");
      all.sort((a, b) => b.at - a.at);
      return json({ orders: all });
    }
    const od = /^\/api\/orders\/(JJ-\d{4,7})$/.exec(p);
    if (od && M === "PUT") {
      let b = {};
      try { b = await req.json(); } catch (e) {}
      const s = store(env), o = await s.get("order:" + od[1]);
      if (!o) return json({ error: "That order was not found." }, 404);
      const NEXT = { paid: ["awaiting", "claimed"], shipped: ["paid"], cancelled: ["awaiting", "claimed", "paid"] };
      if (!NEXT[b.status] || !NEXT[b.status].includes(o.status)) return json({ error: "That step is not possible for this order." }, 400);
      if (b.status === "shipped") { if (!str(b.tracking, 80)) return json({ error: "Add the courier tracking number." }, 400); o.tracking = b.tracking.trim(); }
      const was = o.status;
      o.status = b.status; o[b.status + "At"] = Date.now();
      /* a paid order that is cancelled puts its originals back on sale */
      if (b.status === "cancelled" && was === "paid") {
        const art = await artOf(s);
        { let ch = false; for (const it of o.items) { const w = it.type === "original" && art.works.find(x => x.slug === it.slug); if (w && w.status === "sold") { w.status = "available"; ch = true; } } if (ch) await s.put("art", art); }
      }
      /* an original that is paid for is marked Sold on the site */
      if (b.status === "paid") {
        const art = await artOf(s);
        { let ch = false; for (const it of o.items) { const w = it.type === "original" && art.works.find(x => x.slug === it.slug); if (w && w.status === "available") { w.status = "sold"; ch = true; } } if (ch) await s.put("art", art); }
      }
      await s.put("order:" + o.id, o);
      return json({ ok: true, order: o });
    }

    if (p === "/api/art" && M === "PUT") {
      let d;
      try { d = cleanArt(await req.json()); } catch (e) { d = null; }
      if (!d) return json({ error: "Some details are missing or wrong." }, 400);
      await store(env).put("art", d);
      return json({ ok: true });
    }
    const up = /^\/api\/img\/([a-z0-9-]{1,80})$/.exec(p);
    if (up && M === "PUT") {
      const buf = await req.arrayBuffer();
      const type = imgType(buf);
      if (!type || buf.byteLength > 1.9e6) return json({ error: "That picture could not be used." }, 400);
      await store(env).put("img:" + up[1], { type, buf });
      return json({ ok: true });
    }
    if (up && M === "DELETE") { await store(env).del("img:" + up[1]); return json({ ok: true }); }

    return json({ error: "Not found" }, 404);
  },
};
