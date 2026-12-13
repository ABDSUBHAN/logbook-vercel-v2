/* Vercel adapter: gives the web app the same `window.claude.use(...)` capabilities it has on
   claude.ai, backed by this site's own server (records, images, Claude reading, downloads). */
(() => {
  "use strict";
  /* Each query field is also sent as an "x-lbd-<name>" header: Vercel rewrites may rewrite or drop
     the query string on the way to the function, while headers always arrive unchanged. */
  const argHeaders = (url) => { const h = {}; for (const [k, v] of new URL(url, location.href).searchParams) h["x-lbd-" + k] = v; return h; };
  const api = async (method, url, body, isForm) => {
    const r = await fetch(url, {method, credentials: "same-origin",
      headers: {...argHeaders(url), ...(body && !isForm ? {"Content-Type": "application/json"} : {})},
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined});
    if (r.status === 401) { location.href = "/login.html"; throw {code: "revoked", message: "signed out"}; }
    let j = null; try { j = await r.json(); } catch (e) {}
    if (r.status === 503 && j?.code === "server_not_configured") { location.href = "/login.html?e=config"; throw {code: "revoked", message: j.message}; }
    if (!r.ok) throw {code: j?.code || (r.status === 413 ? "too_large" : "unavailable"), message: j?.message || r.statusText};
    return j;
  };
  const enc = encodeURIComponent;
  const snap = (id, exists, data) => ({id, exists, data: () => (exists ? JSON.parse(JSON.stringify(data)) : undefined),
    metadata: {fromCache: false, hasPendingWrites: false}});

  /* live views: every subscription refetches when the server's change marker moves */
  const listeners = new Set(); let lastV = null, polling = false;
  async function poll() {
    try { const {v} = await api("GET", "/api/db/version"); if (v !== lastV) { lastV = v; for (const f of listeners) f(); } }
    catch (e) {}
    setTimeout(poll, document.hidden ? 15000 : 3000);
  }
  const kick = () => { lastV = null; };
  /* Writes in flight: a snapshot fetched while this tab is saving may predate those saves, so it is
     dropped and fetched again (otherwise newer local results would be overwritten by older ones). */
  let pending = 0, gen = 0;
  const write = async (fn) => { pending++; gen++; try { return await fn(); } finally { pending--; gen++; kick(); } };
  function subscribe(fetcher, next, err) {
    let alive = true, timer = null;
    const run = () => {
      if (!alive) return;
      if (pending) { clearTimeout(timer); timer = setTimeout(run, 400); return; }
      const g = gen;
      fetcher().then(x => {
        if (!alive) return;
        if (pending || g !== gen) { clearTimeout(timer); timer = setTimeout(run, 400); return; }
        next(x);
      }).catch(e => alive && err && err(e));
    };
    listeners.add(run); run(); if (!polling) { polling = true; setTimeout(poll, 3000); }
    return () => { alive = false; clearTimeout(timer); listeners.delete(run); };
  }
  const docRef = (path) => ({
    id: path.split("/").pop(), path,
    get: async () => { const j = await api("GET", `/api/db/doc?path=${enc(path)}`); return snap(path.split("/").pop(), j.exists, j.data); },
    set: (d) => write(() => api("PUT", `/api/db/doc?path=${enc(path)}`, d)).then(() => undefined),
    update: (d) => write(() => api("PATCH", `/api/db/doc?path=${enc(path)}`, d)).then(() => undefined),
    delete: () => write(() => api("DELETE", `/api/db/doc?path=${enc(path)}`)).then(() => undefined),
    onSnapshot: (next, err) => subscribe(async () => { const j = await api("GET", `/api/db/doc?path=${enc(path)}`);
      return snap(path.split("/").pop(), j.exists, j.data); }, next, err),
    collection: (sub) => colRef(path + "/" + sub),
  });
  /* collections are served in pages (keeps every response under Vercel's 4.5 MB limit) */
  async function allDocs(path) {
    const docs = []; let offset = 0;
    for (let i = 0; i < 1000; i++) {
      const j = await api("GET", `/api/db/collection?path=${enc(path)}&offset=${offset}`);
      for (const x of j.docs) docs.push(snap(x.id, true, x.data));
      if (j.next == null) break; offset = j.next;
    }
    return {docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: {}};
  }
  const colRef = (path) => ({
    path, doc: (id) => docRef(path + "/" + (id || crypto.randomUUID().replace(/-/g, ""))),
    add: async (d) => { const r = docRef(path + "/" + crypto.randomUUID().replace(/-/g, "")); await r.set(d); return r; },
    get: () => allDocs(path),
    onSnapshot: (next, err) => subscribe(() => allDocs(path), next, err),
  });
  // clear(): {password, all:true} or {password, readings:[ids], documents:[ids]}; the server checks the team password
  const clear = (body) => write(() => api("POST", "/api/db/clear", body));
  const db = {doc: docRef, collection: colRef, clear};

  /* Claude reading goes through the server, which holds the API key */
  const parseJson = (text) => {
    try { return JSON.parse(text); } catch (e) {}
    const f = text.match(/```(?:json)?\s*([\s\S]*?)```/); if (f) { try { return JSON.parse(f[1]); } catch (e) {} }
    const a = Math.min(...["{", "["].map(c => text.indexOf(c)).filter(i => i >= 0)), b = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch (e) {} }
    throw {code: "invalid_json", message: "reply was not JSON", text};
  };
  let me = null; const meP = api("GET", "/api/me").then(x => (me = x)).catch(() => null);
  const b64 = (blob) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1]); r.onerror = no; r.readAsDataURL(blob); });
  /* Request budget for /api/sample. Base64 makes images 4/3 larger, so the RAW image bytes of one
     request are capped at SAMPLE_RAW_BUDGET, shared between the images. Normal pages (3 images of
     ~0.2-0.6 MB from the page renderer) are well inside it and are sent unchanged. */
  const REQUEST_LIMIT = 4_400_000;           // what the server accepts
  const SAMPLE_BODY_TARGET = 4_000_000;      // what we aim for (headroom for prompt + JSON)
  const SAMPLE_RAW_BUDGET = 2_850_000;       // 2.85 MB raw -> 3.8 MB base64
  async function buildSampleBody(prompt, imgs) {
    const per = Math.floor(SAMPLE_RAW_BUDGET / Math.max(1, imgs.length));
    for (let attempt = 0; attempt < 4; attempt++) {
      const cap = Math.floor(per * Math.pow(0.7, attempt));
      const images = [];
      for (const b of imgs) { const small = await shrink(b, cap); images.push({type: small.type || "image/jpeg", data: await b64(small)}); }
      const body = JSON.stringify({prompt, images});
      if (body.length <= SAMPLE_BODY_TARGET) return body;
    }
    throw {code: "image_rejected", message: "the page images could not be made small enough to send"};
  }
  async function sample(input, opts = {}) {
    const imgs = opts.images ? (opts.images instanceof Blob ? [opts.images] : [...opts.images]) : [];
    if (imgs.length > 5) throw {code: "image_rejected", message: "at most 5 images"};
    const prompt = typeof input === "string" ? input : input.map(t => t.content).join("\n\n");
    const body = await buildSampleBody(prompt, imgs);
    if (body.length > REQUEST_LIMIT) throw {code: "image_rejected", message: "request too large"};
    const r = await fetch("/api/sample", {method: "POST", credentials: "same-origin", headers: {"Content-Type": "application/json"}, body});
    if (r.status === 401) { location.href = "/login.html"; throw {code: "revoked"}; }
    const j = await r.json().catch(() => null);
    if (!r.ok) throw {code: j?.code || (r.status === 413 ? "image_rejected" : "upstream_error"), message: j?.message || r.statusText};
    return {text: j.text, truncated: !!j.truncated, modelTierApplied: opts.modelTier || "default"};
  }
  /* keep every request under Vercel's 4.5 MB limit: re-encode big images in the browser */
  async function shrink(blob, maxBytes) {
    if (blob.size <= maxBytes) return blob;
    const bmp = await createImageBitmap(blob);
    let scale = Math.min(1, Math.sqrt(maxBytes / blob.size) * 1.15), q = 0.85, out = blob;
    for (let i = 0; i < 6 && out.size > maxBytes; i++) {
      const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(bmp.width * scale)); c.height = Math.max(1, Math.round(bmp.height * scale));
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
      out = await new Promise(r => c.toBlob(r, "image/jpeg", q)); scale *= 0.85; q = Math.max(0.6, q - 0.07);
    }
    return out;
  }
  sample.json = async (input, opts) => parseJson((await sample(input, opts)).text);
  sample.limits = async () => { await meP; return me?.claude ? {maxPromptBytes: 200000, images: {maxCount: 5, maxInputBytes: 5e6, mediaTypes: ["image/jpeg", "image/png", "image/webp"]}} : {maxPromptBytes: 0}; };

  const assets = {
    upload: async (blob, opts = {}) => {
      // originals (File objects) are not kept on Vercel; the page image used for reading and review is
      if (blob instanceof File) throw {code: "quota_or_state", message: "originals are not stored on this host"};
      const small = await shrink(blob, 3_700_000);   // server accepts up to 3.8 MB per image
      if (small.size > 3_800_000) throw {code: "too_large", message: "page image too large"};
      const type = small === blob ? (opts.type || blob.type || "image/jpeg") : "image/jpeg";
      const r = await fetch(`/api/assets?type=${enc(type)}`, {method: "POST", credentials: "same-origin", headers: {"Content-Type": "application/octet-stream", "x-lbd-type": type}, body: small});
      if (r.status === 401) { location.href = "/login.html"; throw {code: "revoked"}; }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw {code: j.code || "upstream_error", message: j.message || r.statusText};
      return j;
    },
  };
  const downloads = {
    save: async ({filename, data}) => {
      const b = data instanceof Blob ? data : new Blob([data]); const url = URL.createObjectURL(b);
      const a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000); return {status: "saved"};
    },
  };
  const user = {
    id: async () => { await meP; return me?.name ? "u:" + me.name : null; },
    me: async () => { await meP; return {id: me?.name ? "u:" + me.name : null, name: me?.name || ""}; },
    isOwner: () => true, canEdit: () => true, can: () => true,
    profiles: async (ids) => Object.fromEntries(ids.map(i => [i, {name: String(i).replace(/^u:/, "")}])),
  };
  window.__lbdBuildSampleBody = buildSampleBody;   // used by the automated size tests
  const caps = {db, sample, assets, downloads, user};
  window.claude = {use: async (name) => {
    if (name === "sample") { await meP; return me?.claude ? sample : null; }
    return caps[name] ?? null;
  }};
})();
