// Serve the web/ reader locally so it can be opened in a real browser.
//
//   node scripts/serve-web.mjs [port]
//
// Serves the repository root (so /samples/*.pdf is reachable) and redirects
// / to /web/index.html. The MIME table is explicit: .mjs must be
// text/javascript or the browser refuses to load pdf.mjs as an ES module.

import { createServer } from "node:http";
import { createReadStream, statSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.argv[2] || process.env.PORT || 4173);

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".pfb": "application/octet-stream",
  ".bcmap": "application/octet-stream",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};

const server = createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    res.writeHead(400).end("bad request");
    return;
  }

  if (pathname === "/") {
    res.writeHead(302, { location: "/web/index.html" }).end();
    return;
  }

  const file = path.join(root, pathname);
  // Never serve anything outside the repository root.
  if (!file.startsWith(root + path.sep) && file !== root) {
    res.writeHead(403).end("forbidden");
    return;
  }

  let stat;
  try {
    stat = statSync(file);
    if (stat.isDirectory()) {
      const index = path.join(file, "index.html");
      if (statSync(index).isFile()) {
        const target = pathname.endsWith("/") ? pathname + "index.html" : pathname + "/index.html";
        res.writeHead(302, { location: target }).end();
        return;
      }
      throw new Error("not a file");
    }
    if (!stat.isFile()) throw new Error("not a file");
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found: " + pathname);
    return;
  }

  res.writeHead(200, {
    "content-type": types[path.extname(file).toLowerCase()] || "application/octet-stream",
    "content-length": stat.size,
    "cache-control": "no-cache",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
  console.log("serving " + root);
  console.log("open http://127.0.0.1:" + port + "/web/index.html");
  // Print the sample documents that can be dragged in.
  try {
    const samples = readdirSync(path.join(root, "samples"), { withFileTypes: true });
    console.log("samples: " + samples.filter(d => d.isFile()).map(d => d.name).join(", "));
  } catch {}
});
