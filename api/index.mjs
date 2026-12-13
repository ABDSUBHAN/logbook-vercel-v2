// Logbook Digitizer - the whole server side as ONE Vercel Function (Web-standard fetch handler).
// vercel.json rewrites /api/* and /_blob/* here.
//
// Storage:  records  -> Upstash Redis (Vercel Marketplace, free tier)  KV_REST_API_URL / KV_REST_API_TOKEN
//           images   -> Vercel Blob (Storage tab)                       BLOB_READ_WRITE_TOKEN
// Claude:   ANTHROPIC_API_KEY (server side only)
// Access:   APP_PASSWORD (shared team password), SECRET_KEY (signs login cookies) - BOTH REQUIRED.
//           Without them the app refuses every sign-in and every data request (fail closed).
import crypto from "node:crypto";

const env = (k, d = "") => (process.env[k] ?? d).trim();
const REDIS_URL = env("KV_REST_API_URL") || env("UPSTASH_REDIS_REST_URL");
const REDIS_TOKEN = env("KV_REST_API_TOKEN") || env("UPSTASH_REDIS_REST_TOKEN");
const API_KEY = env("ANTHROPIC_API_KEY");
const BASE_URL = env("ANTHROPIC_BASE_URL", "https://api.anthropic.com").replace(/\/$/, "");
// Default model: "claude-sonnet-5-5" is listed as a current Claude API model ID in Anthropic's
// models overview (platform.claude.com/docs/en/about-claude/models/overview). Override with CLAUDE_MODEL.
const MODEL = env("CLAUDE_MODEL", "claude-sonnet-5-5");
const PASSWORD = env("APP_PASSWORD");
const SECRET_KEY = env("SECRET_KEY");
const MIN_PASSWORD = 8, MIN_SECRET = 32;
// Security configuration problems; any entry here disables sign-in and all data routes.
const CONFIG_ERRORS = [
  ...(!PASSWORD ? ["APP_PASSWORD is not set"] : PASSWORD.length < MIN_PASSWORD ? [`APP_PASSWORD must be at least ${MIN_PASSWORD} characters`] : []),
  ...(!SECRET_KEY ? ["SECRET_KEY is not set"] : SECRET_KEY.length < MIN_SECRET ? [`SECRET_KEY must be at least ${MIN_SECRET} characters`] : []),
];
const SECURE_CONFIG = CONFIG_ERRORS.length === 0;
// Sessions are signed with SECRET_KEY and bound to the current APP_PASSWORD: changing either one
// signs everybody out.
const SIGNING_KEY = SECURE_CONFIG ? crypto.createHash("sha256").update(SECRET_KEY + "\u0000" + PASSWORD).digest() : null;
// Vercel Functions accept at most 4.5 MB per request and return at most 4.5 MB per response.
// Stay clearly below both.
const MAX_BODY = 4_400_000;
const MAX_IMAGE_BYTES = 3_800_000;          // one page image upload
const MAX_SAMPLE_IMAGES = 5;
const PAGE_LIMIT = 400;                      // documents per collection page (keeps responses small)
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {status, headers: {"content-type": "application/json", "cache-control": "no-store", ...headers}});
const fail = (code, message, status = 400) => json({code, message}, status);

// ------------------------------------------------------------------ Redis (Upstash REST protocol)
async function redis(...cmd) {
  if (!REDIS_URL || !REDIS_TOKEN) throw Object.assign(new Error("database not connected"), {code: "db_missing"});
  const r = await fetch(REDIS_URL, {method: "POST", headers: {authorization: `Bearer ${REDIS_TOKEN}`, "content-type": "application/json"},
    body: JSON.stringify(cmd)});
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw Object.assign(new Error(j.error || `redis ${r.status}`), {code: "db_error"});
  return j.result;
}

// ------------------------------------------------------------------ sessions
const sign = (v) => Buffer.from(v).toString("base64url") + "." + crypto.createHmac("sha256", SIGNING_KEY).update(v).digest("hex").slice(0, 32);
function unsign(t) {
  if (!SIGNING_KEY || !t || !t.includes(".")) return null;
  const [b, s] = [t.slice(0, t.lastIndexOf(".")), t.slice(t.lastIndexOf(".") + 1)];
  let v; try { v = Buffer.from(b, "base64url").toString(); } catch { return null; }
  const good = crypto.createHmac("sha256", SIGNING_KEY).update(v).digest("hex").slice(0, 32);
  return s.length === good.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good)) ? v : null;
}
const cookie = (req, name) => (req.headers.get("cookie") || "").split(/;\s*/).map(c => c.split("=")).find(([k]) => k === name)?.[1];
const userOf = (req) => unsign(decodeURIComponent(cookie(req, "lbd_session") || ""));

function checkPath(p, isDoc) {
  const parts = (p || "").split("/");
  if (!p || parts.length > 16 || parts.some(s => !SEG.test(s) || s === "." || s === "..")) throw Object.assign(new Error("bad path"), {code: "invalid_argument"});
  if ((parts.length % 2 === 0) !== isDoc) throw Object.assign(new Error("bad path parity"), {code: "invalid_argument"});
  return isDoc ? {coll: parts.slice(0, -1).join("/"), id: parts.at(-1)} : {coll: p};
}
const merge = (a, b) => { const o = {...a}; for (const [k, v] of Object.entries(b)) o[k] = v && typeof v === "object" && !Array.isArray(v) && o[k] && typeof o[k] === "object" && !Array.isArray(o[k]) ? merge(o[k], v) : v; return o; };
async function readBody(req, limit = MAX_BODY) {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > limit) throw Object.assign(new Error("too large"), {code: "too_large"});
  const buf = Buffer.from(await req.arrayBuffer());
  if (buf.length > limit) throw Object.assign(new Error("too large"), {code: "too_large"});
  return buf;
}

// ------------------------------------------------------------------ routes
async function route(req) {
  const url = new URL(req.url);
  // vercel.json rewrites pass the original path as ?__p= (falls back to the real pathname)
  const p = url.searchParams.get("__p") ? "/" + url.searchParams.get("__p").replace(/^\/+/, "") : url.pathname;
  const m = req.method;
  // Request fields arrive as "x-lbd-<name>" headers (always intact through Vercel rewrites);
  // the query string is only a fallback.
  const arg = (k) => req.headers.get("x-lbd-" + k) ?? url.searchParams.get(k);

  if (p === "/api/health") {
    const status = {security: SECURE_CONFIG, database: !!(REDIS_URL && REDIS_TOKEN), images: !!env("BLOB_READ_WRITE_TOKEN"), claude: !!API_KEY};
    // names of missing settings only; never their values
    return json({ok: Object.values(status).every(Boolean), ...status, problems: CONFIG_ERRORS}, 200);
  }

  if (p === "/api/login" && m === "POST") {
    if (!SECURE_CONFIG) return new Response(null, {status: 303, headers: {location: "/login.html?e=config"}});
    let form; try { form = new URLSearchParams((await readBody(req, 10000)).toString()); } catch { return fail("too_large", "request too large", 413); }
    const pw = form.get("password") || "";
    const a = crypto.createHash("sha256").update(pw).digest(), b = crypto.createHash("sha256").update(PASSWORD).digest();
    if (!crypto.timingSafeEqual(a, b)) {
      await new Promise(r => setTimeout(r, 800));
      return new Response(null, {status: 303, headers: {location: "/login.html?e=1"}});
    }
    const who = (form.get("name") || "").replace(/[^\w .@-]/g, "").trim().slice(0, 40) || "user";
    const secure = url.protocol === "https:" ? "; Secure" : "";
    return new Response(null, {status: 303, headers: {location: "/",
      "set-cookie": `lbd_session=${encodeURIComponent(sign(who))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 60}${secure}`}});
  }
  if (p === "/api/logout") return new Response(null, {status: 303, headers: {location: "/login.html", "set-cookie": "lbd_session=; Path=/; Max-Age=0"}});

  if (!SECURE_CONFIG) return fail("server_not_configured", "the server's security settings are incomplete; see /api/health", 503);
  const user = userOf(req);
  if (!user) return fail("unauthenticated", "sign in", 401);

  if (p === "/api/me") return json({name: user, claude: !!API_KEY, storeOriginals: false,
    limits: {requestBytes: MAX_BODY, imageBytes: MAX_IMAGE_BYTES, sampleImages: MAX_SAMPLE_IMAGES, pageSize: PAGE_LIMIT},
    database: !!(REDIS_URL && REDIS_TOKEN)});

  // -------- records
  if (p === "/api/db/version") return json({v: String((await redis("GET", "lbd:v")) ?? "0")});
  if (p === "/api/db/collection" && m === "GET") {
    // paged so a growing collection never exceeds Vercel's 4.5 MB response limit
    const {coll} = checkPath(arg("path"), false);
    const offset = Math.max(0, parseInt(arg("offset") || "0", 10) || 0);
    const keys = ((await redis("HKEYS", `lbd:c:${coll}`)) || []).sort();
    const page = keys.slice(offset, offset + PAGE_LIMIT);
    const vals = page.length ? await redis("HMGET", `lbd:c:${coll}`, ...page) : [];
    const docs = page.map((id, i) => ({id, data: vals[i] == null ? null : JSON.parse(vals[i])})).filter(d => d.data);
    const next = offset + PAGE_LIMIT < keys.length ? offset + PAGE_LIMIT : null;
    return json({docs, next, total: keys.length});
  }
  if (p === "/api/db/doc") {
    const {coll, id} = checkPath(arg("path"), true);
    const key = `lbd:c:${coll}`;
    if (m === "GET") { const raw = await redis("HGET", key, id); return json({exists: raw != null, data: raw ? JSON.parse(raw) : null}); }
    if (m === "DELETE") { await redis("HDEL", key, id); await redis("INCR", "lbd:v"); return json({ok: true}); }
    let body; try { body = JSON.parse((await readBody(req, 300 * 1024)).toString() || "null"); }
    catch (e) { return e.code === "too_large" ? fail("too_large", "document too large", 413) : fail("invalid_argument", "body is not JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail("invalid_argument", "document must be an object");
    let next = body;
    if (m === "PATCH") {
      const raw = await redis("HGET", key, id);
      if (raw == null) return fail("invalid_argument", "document does not exist");
      next = merge(JSON.parse(raw), body);
    } else if (m !== "PUT") return fail("invalid_request", "method", 405);
    const s = JSON.stringify(next);
    if (s.length > 256 * 1024) return fail("invalid_argument", "document too large");
    await redis("HSET", key, id, s);
    await redis("INCR", "lbd:v");
    return json({ok: true});
  }

  // -------- clear records: needs the team password again, so one click can never wipe the shared data.
  // {password, all:true} = every reading, document and stored page image (settings are kept);
  // {password, readings:[ids], documents:[ids]} = only those (and the page images of those documents).
  if (p === "/api/db/clear" && m === "POST") {
    let body; try { body = JSON.parse((await readBody(req, 1_000_000)).toString() || "null"); }
    catch (e) { return e.code === "too_large" ? fail("too_large", "too many ids at once", 413) : fail("invalid_argument", "body is not JSON"); }
    if (!body || typeof body !== "object") return fail("invalid_argument", "body must be an object");
    const a = crypto.createHash("sha256").update(String(body.password || "")).digest(), b = crypto.createHash("sha256").update(PASSWORD).digest();
    if (!crypto.timingSafeEqual(a, b)) { await new Promise(r => setTimeout(r, 800)); return fail("wrong_password", "the team password is not correct", 403); }
    const ids = (v) => { if (v == null) return []; if (!Array.isArray(v) || v.length > 20000 || !v.every(x => typeof x === "string" && SEG.test(x))) throw Object.assign(new Error("bad ids"), {code: "invalid_argument"}); return v; };
    let readings, documents;
    try { readings = ids(body.readings); documents = ids(body.documents); } catch { return fail("invalid_argument", "ids must be a list of record ids"); }
    const hdel = async (key, list) => { for (let i = 0; i < list.length; i += 200) await redis("HDEL", key, ...list.slice(i, i + 200)); };
    // page images that belong to the documents being removed
    let assetIds = [];
    if (body.all === true) {
      readings = (await redis("HKEYS", "lbd:c:readings")) || [];
      documents = (await redis("HKEYS", "lbd:c:documents")) || [];
      assetIds = (await redis("HKEYS", "lbd:blobs")) || [];
    } else if (documents.length) {
      for (let i = 0; i < documents.length; i += 200) {
        const raws = (await redis("HMGET", "lbd:c:documents", ...documents.slice(i, i + 200))) || [];
        for (const raw of raws) { try { for (const pg of JSON.parse(raw)?.pages || []) if (pg.asset && SEG.test(pg.asset)) assetIds.push(pg.asset); } catch {} }
      }
    }
    let imagesDeleted = 0, imageError = null;
    if (assetIds.length && env("BLOB_READ_WRITE_TOKEN")) {
      const urls = [];
      for (let i = 0; i < assetIds.length; i += 200) {
        const vals = (await redis("HMGET", "lbd:blobs", ...assetIds.slice(i, i + 200))) || [];
        vals.forEach(v => { if (v && v.startsWith("private:")) urls.push(v.slice(8)); });
      }
      try { const {del} = await import("@vercel/blob"); for (let i = 0; i < urls.length; i += 100) await del(urls.slice(i, i + 100)); imagesDeleted = urls.length; await hdel("lbd:blobs", assetIds); }
      catch (e) { imageError = "page images could not be deleted from storage; the records were still cleared"; console.error("blob delete failed", e?.message); }
    }
    await hdel("lbd:c:readings", readings); await hdel("lbd:c:documents", documents);
    await redis("INCR", "lbd:v");
    console.log("records cleared by", user, {readings: readings.length, documents: documents.length, imagesDeleted});
    return json({ok: true, readings: readings.length, documents: documents.length, imagesDeleted, imageError});
  }

  // -------- images: PRIVATE Vercel Blob only. If private storage is unavailable the upload fails;
  // there is deliberately no fallback to public storage.
  if (p === "/api/assets" && m === "POST") {
    if (!env("BLOB_READ_WRITE_TOKEN")) return fail("capability_disabled", "image storage is not connected (create a private Blob store)", 503);
    const ctype = (arg("type") || req.headers.get("content-type") || "").split(";")[0];
    if (!["image/jpeg", "image/png", "image/webp"].includes(ctype)) return fail("unsupported_type", ctype);
    let buf; try { buf = await readBody(req, MAX_IMAGE_BYTES); } catch { return fail("too_large", `image over ${MAX_IMAGE_BYTES} bytes`, 413); }
    if (!buf.length) return fail("invalid_request", "empty");
    const id = crypto.randomBytes(16).toString("hex");
    let blob;
    try {
      const {put} = await import("@vercel/blob");
      blob = await put(`pages/${id}.${ctype.split("/")[1]}`, buf, {access: "private", addRandomSuffix: true, contentType: ctype});
    } catch (e) {
      console.error("private blob upload failed:", e?.name || "", e?.message || e);
      return fail("storage_unavailable", "private image storage is unavailable; the image was not stored", 503);
    }
    await redis("HSET", "lbd:blobs", id, "private:" + blob.url);
    return json({id, url: `/_blob/${id}`, sizeBytes: buf.length, contentType: ctype});
  }
  const bm = p.match(/^\/_blob\/([0-9a-f]{32})$/);
  if (bm) {
    const u = await redis("HGET", "lbd:blobs", bm[1]);
    if (!u || !u.startsWith("private:")) return new Response("not found", {status: 404});
    let r;
    try { const {get} = await import("@vercel/blob"); r = await get(u.slice(8), {access: "private"}); }
    catch (e) { console.error("private blob read failed:", e?.message || e); return new Response("image storage unavailable", {status: 503}); }
    if (!r || r.statusCode !== 200) return new Response("not found", {status: 404});
    return new Response(r.stream, {headers: {"content-type": r.blob.contentType || "image/jpeg", "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff"}});
  }

  // -------- Claude
  if (p === "/api/sample" && m === "POST") {
    if (!API_KEY) return fail("unavailable", "ANTHROPIC_API_KEY is not set", 503);
    let body;
    try { body = JSON.parse((await readBody(req)).toString()); }
    catch (e) { return e.code === "too_large" ? fail("payload_too_large", `request over ${MAX_BODY} bytes`, 413) : fail("invalid_request", "body is not JSON"); }
    const imgs = Array.isArray(body.images) ? body.images : [];
    if (imgs.length > MAX_SAMPLE_IMAGES) return fail("invalid_request", `at most ${MAX_SAMPLE_IMAGES} images`);
    for (const im of imgs) {
      if (!im || !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(im.type) || typeof im.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(im.data))
        return fail("image_rejected", "images must be base64 JPEG, PNG, WebP or GIF");
      if (im.data.length * 0.75 > 5_000_000) return fail("image_rejected", "image over 5 MB");
    }
    const content = imgs.map(im => ({type: "image", source: {type: "base64", media_type: im.type, data: im.data}}));
    content.push({type: "text", text: String(body.prompt || "").slice(0, 200000) + "\n\nYour reply is parsed by a program: reply with the JSON only."});
    let r;
    try {
      r = await fetch(`${BASE_URL}/v1/messages`, {method: "POST", headers: {"x-api-key": API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"},
        body: JSON.stringify({model: MODEL, max_tokens: 8000, messages: [{role: "user", content}]})});
    } catch (e) { return fail("upstream_error", String(e).slice(0, 200), 502); }
    if (r.status === 429) return fail("rate_limited", "Anthropic API rate limit", 429);
    if (!r.ok) {
      // Name the cause so the page can say what to fix (Anthropic error bodies never contain the key).
      const raw = (await r.text()).slice(0, 500);
      let msg = raw; try { msg = JSON.parse(raw)?.error?.message || raw; } catch {}
      console.error("Claude API error", r.status, msg);
      const code = /credit balance/i.test(msg) ? "billing"
        : r.status === 401 ? "bad_key"
        : r.status === 403 ? "key_forbidden"
        : r.status === 404 || /model/i.test(msg) && r.status === 400 ? "model_unavailable"
        : r.status === 529 || r.status >= 500 ? "overloaded" : "upstream_error";
      return fail(code, String(msg).slice(0, 300), 502);
    }
    const out = await r.json();
    const text = (out.content || []).filter(b => b.type === "text").map(b => b.text).join("");
    if (!text.trim()) return fail("empty_completion", "no text", 502);
    return json({text, truncated: out.stop_reason === "max_tokens"});
  }
  return fail("not_found", p, 404);
}

export default {
  async fetch(req) {
    try { return await route(req); }
    catch (e) {
      const code = e.code || "upstream_error";
      return fail(code, e.message || String(e), code === "invalid_argument" ? 400 : code === "db_missing" ? 503 : 500);
    }
  },
};
