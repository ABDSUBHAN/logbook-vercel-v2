// Local stand-in for Vercel: static files from public/ first, then vercel.json rewrites to the
// function, vercel.json headers on every response, Vercel's 4.5 MB request/response limits, plus an
// in-memory Upstash Redis REST mock. Test use only.
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import url from "node:url";
const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const PORT = +process.env.PORT || 8796;
// --- Upstash REST mock
const store = new Map();
const redisSrv = http.createServer((req, res) => { let b = ""; req.on("data", c => b += c); req.on("end", () => {
  if (req.headers.authorization !== "Bearer t") { res.writeHead(401); return res.end('{"error":"unauthorized"}'); }
  const [cmd, ...a] = JSON.parse(b); let result = null; const h = k => store.get(k) ?? (store.set(k, new Map()), store.get(k));
  switch (cmd) { case "HSET": h(a[0]).set(a[1], a[2]); result = 1; break; case "HGET": result = store.get(a[0])?.get(a[1]) ?? null; break;
    case "HGETALL": result = [...(store.get(a[0]) ?? new Map())].flat(); break; case "HDEL": result = a.slice(1).filter(k => store.get(a[0])?.delete(k)).length; break;
    case "INCR": { const v = (+store.get(a[0]) || 0) + 1; store.set(a[0], String(v)); result = v; break; }
    case "GET": result = store.get(a[0]) ?? null; break;
    case "HKEYS": result = [...(store.get(a[0]) ?? new Map()).keys()]; break;
    case "HMGET": result = a.slice(1).map(f => store.get(a[0])?.get(f) ?? null); break; default: res.writeHead(400); return res.end('{"error":"cmd"}'); }
  res.writeHead(200, {"content-type": "application/json"}); res.end(JSON.stringify({result})); }); });
redisSrv.listen(PORT + 1);
if (process.env.NO_REDIS !== "1") { process.env.KV_REST_API_URL = `http://127.0.0.1:${PORT + 1}`; process.env.KV_REST_API_TOKEN = "t"; }
const {default: fn} = await import(path.join(ROOT, "api/index.mjs"));
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json")));
const VERCEL_LIMIT = 4.5 * 1000 * 1000;   // conservative reading of Vercel's "4.5 MB"
const extraHeaders = (pathname) => { const h = {};
  for (const rule of cfg.headers || []) { const re = new RegExp("^" + rule.source.replace("(.*)", ".*") + "$"); if (re.test(pathname)) for (const {key, value} of rule.headers) h[key.toLowerCase()] = value; }
  return h; };
const types = {".html": "text/html", ".js": "application/javascript", ".pdf": "application/pdf", ".jpg": "image/jpeg", ".css": "text/css"};
http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  let fp = path.join(ROOT, cfg.outputDirectory, u.pathname === "/" ? "index.html" : decodeURIComponent(u.pathname));
  if (fp.startsWith(path.join(ROOT, cfg.outputDirectory)) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
    res.writeHead(200, {"content-type": types[path.extname(fp)] || "application/octet-stream", ...extraHeaders(u.pathname)}); return fs.createReadStream(fp).pipe(res); }
  let target = null;
  // Like Vercel: every named parameter in a rewrite source (":name" or ":name*") is ALSO added to the
  // destination's query string under its own name, overriding a same-named query parameter the
  // browser sent (vercel.com/docs/routing/rewrites: "/resize/:width/:height" -> "/api/sharp?width=..&height=..").
  let named = {};
  for (const r of cfg.rewrites) {
    const names = [];
    const re = new RegExp("^" + r.source.replace(/:(\w+)(\*)?/g, (_, n, star) => { names.push(n); return star ? "(.*)" : "([^/]+)"; }) + "$");
    const m = u.pathname.match(re);
    if (m) { named = Object.fromEntries(names.map((n, i) => [n, m[i + 1]]));
      target = r.destination.replace(/:(\w+)\*?/g, (_, n) => named[n] ?? ""); break; } }
  if (!target) { res.writeHead(404); return res.end("404"); }
  const chunks = []; for await (const c of req) chunks.push(c); const body = Buffer.concat(chunks);
  if (body.length > VERCEL_LIMIT) { res.writeHead(413); return res.end("FUNCTION_PAYLOAD_TOO_LARGE"); }   // Vercel's limit
  // DROP_QUERY=1 simulates a platform that forwards only the rewrite destination's own query.
  const t = new URL(target, u);
  if (process.env.DROP_QUERY !== "1") for (const [k, v] of u.searchParams) if (!t.searchParams.has(k)) t.searchParams.set(k, v);
  for (const [k, v] of Object.entries(named)) t.searchParams.set(k, v);
  const resp = await fn.fetch(new Request(t, {method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body}));
  const out = Buffer.from(await resp.arrayBuffer());
  if (out.length > VERCEL_LIMIT) { res.writeHead(500); return res.end("FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE"); }
  const hdr = {...extraHeaders(u.pathname)}; resp.headers.forEach((v, k) => { if (k !== "set-cookie") hdr[k] = v; });
  const sc = resp.headers.getSetCookie?.() || []; if (sc.length) hdr["set-cookie"] = sc;
  res.writeHead(resp.status, hdr); res.end(out);
}).listen(PORT, () => console.log("dev on", PORT));
