// Local fake of the Vercel Blob API for automated tests (the real @vercel/blob SDK talks to it via
// VERCEL_BLOB_API_URL). Never used in production.
//   PUT  /?pathname=...      upload (honours x-vercel-blob-access / x-add-random-suffix)
//   GET  /<pathname>         download (private blobs need the bearer token)
//   POST /__mode {mode}      "ok" | "deny_private" (store is public-only) | "down" (store suspended)
//   GET  /__log              every upload attempt, to prove no public fallback happens
import http from "node:http"; import crypto from "node:crypto";
const PORT = +process.env.MOCK_BLOB_PORT || 8795;
const TOKEN = process.env.MOCK_BLOB_TOKEN || "vercel_blob_rw_teststore_secretvalue";
let mode = process.env.MOCK_BLOB_MODE || "ok";
const blobs = new Map(); const log = [];
const send = (res, status, obj, headers = {}) => { res.writeHead(status, {"content-type": "application/json", ...headers}); res.end(JSON.stringify(obj)); };
http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const chunks = []; for await (const c of req) chunks.push(c); const body = Buffer.concat(chunks);
  if (u.pathname === "/__mode" && req.method === "POST") { mode = JSON.parse(body).mode; log.length = 0; return send(res, 200, {mode}); }
  if (u.pathname === "/__log") return send(res, 200, {mode, log, stored: blobs.size});
  const auth = req.headers.authorization === `Bearer ${TOKEN}`;
  if (req.method === "POST" && u.pathname === "/delete") {   // del(): {urls:[...]}
    if (mode === "down") return send(res, 503, {error: {code: "service_unavailable"}});
    const urls = JSON.parse(body).urls || []; for (const x of urls) blobs.delete(new URL(x).pathname);
    log.push({deleted: urls.length}); return send(res, 200, {});
  }
  if (req.method === "PUT" && u.pathname === "/") {
    const access = req.headers["x-vercel-blob-access"]; const pathname = u.searchParams.get("pathname");
    log.push({access, pathname, bytes: body.length});
    if (!auth) return send(res, 403, {error: {code: "forbidden", message: "Access denied, please provide a valid token for this resource."}});
    if (mode === "down") return send(res, 403, {error: {code: "store_suspended", message: "This store has been suspended."}});
    if (mode === "deny_private" && access === "private") return send(res, 400, {error: {code: "bad_request", message: "Cannot use private access on a public store."}});
    const suffix = req.headers["x-add-random-suffix"] === "1" ? "-" + crypto.randomBytes(6).toString("hex") : "";
    const finalPath = pathname.replace(/(\.[a-z0-9]+)?$/i, m => suffix + m);
    const ctype = req.headers["x-content-type"] || "application/octet-stream";
    blobs.set("/" + finalPath, {body, ctype, access});
    const url = `http://127.0.0.1:${PORT}/${finalPath}`;
    return send(res, 200, {url, downloadUrl: url + "?download=1", pathname: finalPath, contentType: ctype, contentDisposition: "inline", etag: '"1"'});
  }
  if (req.method === "GET") {
    const b = blobs.get(u.pathname);
    if (!b) { res.writeHead(404); return res.end(); }
    if (b.access === "private" && !auth) { res.writeHead(403); return res.end(); }
    res.writeHead(200, {"content-type": b.ctype, "content-length": b.body.length, "last-modified": new Date().toUTCString(), etag: '"1"'});
    return res.end(b.body);
  }
  res.writeHead(404); res.end();
}).listen(PORT, () => console.log("mock blob on", PORT, "mode", mode));
