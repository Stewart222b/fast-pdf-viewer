// Serve a repository tree and auto-open one PDF for side-by-side review.
// Usage: node scripts/serve-web-compare.mjs <port> [pdf-relative-path]
//
// Same static-file behavior as scripts/serve-web.mjs, plus:
// - GET  /api/startup  -> { hasFile, id, name, path }
// - GET  /opened/<id>.pdf -> the selected PDF
// This mirrors desktop/app.py's startup API so the web reader opens the
// document immediately instead of showing the empty state.

import { createServer } from "node:http";
import { createReadStream, statSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.argv[2] || process.env.PORT || 4173);
const relativePdf = process.argv[3] || "samples/demo.pdf";
const pdfPath = path.resolve(root, relativePdf);
const pdfId = "compare";
const pdfName = path.basename(pdfPath);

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

function sendJson(res, value) {
  const body = JSON.stringify(value);
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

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
  if (pathname === "/api/startup") {
    sendJson(res, { hasFile: true, id: pdfId, name: pdfName, path: pdfPath });
    return;
  }
  if (pathname === `/opened/${pdfId}.pdf`) {
    const stat = statSync(pdfPath);
    res.writeHead(200, { "content-type": "application/pdf", "content-length": stat.size, "cache-control": "no-store" });
    createReadStream(pdfPath).pipe(res);
    return;
  }

  const file = path.join(root, pathname);
  if (!file.startsWith(root + path.sep)) {
    res.writeHead(403).end("forbidden");
    return;
  }

  let stat;
  try {
    stat = statSync(file);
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
  console.log("auto-open " + pdfPath);
  try {
    const samples = readdirSync(path.join(root, "samples"), { withFileTypes: true });
    console.log("samples: " + samples.filter(d => d.isFile()).map(d => d.name).join(", "));
  } catch {}
});
