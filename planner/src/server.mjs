// Local dev server wrapping the shared Web-Standard API handler + static public/ files.
// Usage: cd planner && npm start  ->  http://127.0.0.1:8787

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApiHandler } from "./apiHandler.mjs";
import { createStoreFromEnv } from "./store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const DATA_DIR = path.join(__dirname, "..", "data");

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";

const store = createStoreFromEnv({ dataDir: DATA_DIR, env: process.env });
const handleApi = createApiHandler({ store, env: process.env });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > 128 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || `${HOST}:${PORT}`}`);

  if (url.pathname.startsWith("/api/")) {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      const method = (req.method || "GET").toUpperCase();
      const body = method === "GET" || method === "HEAD" ? undefined : await collectBody(req);
      const webReq = new Request(url.toString(), { method, headers, body });
      const webRes = await handleApi(webReq, { clientIp: req.socket.remoteAddress || "127.0.0.1" });

      const outHeaders = {};
      webRes.headers.forEach((val, key) => {
        outHeaders[key] = val;
      });
      const buf = Buffer.from(await webRes.arrayBuffer());
      outHeaders["Content-Length"] = String(buf.length);
      res.writeHead(webRes.status, outHeaders);
      res.end(buf);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "server_error", message: err.message }));
    }
    return;
  }

  // Static files for Web Planner
  if ((req.method || "GET").toUpperCase() === "GET") {
    const rel = url.pathname === "/" ? "index.html" : url.pathname === "/privacy" ? "privacy.html" : url.pathname.replace(/^\/+/, "");
    const target = path.join(PUBLIC_DIR, path.normalize(rel));
    if (target.startsWith(PUBLIC_DIR) && fs.existsSync(target) && fs.statSync(target).isFile()) {
      const ext = path.extname(target);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      return fs.createReadStream(target).pipe(res);
    }
  }

  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "not_found" }));
});

server.listen(PORT, HOST, () => {
  console.log(`[GarMap-API ${new Date().toISOString()}] Listening on http://${HOST}:${PORT} (store=${store.kind})`);
});
