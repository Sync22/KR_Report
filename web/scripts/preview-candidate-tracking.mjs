import { access } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const host = "127.0.0.1";
const defaultPort = 3010;
const storedApis = new Set([
  "/api/archive", "/api/candidate-evidence", "/api/category", "/api/category-trend",
  "/api/market", "/api/stocks/search", "/api/observation-summary", "/api/observation/backtest",
]);

export function isStoredPreviewRequest({ url, method, headers }, port = defaultPort) {
  const origin = `http://${host}:${port}`;
  const allowedHosts = [`${host}:${port}`, `localhost:${port}`];
  if ((method !== "GET" && method !== "HEAD") || !allowedHosts.includes(headers.host) ||
      (headers["x-forwarded-host"] && !allowedHosts.includes(headers["x-forwarded-host"])) ||
      typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return false;
  const request = new URL(url, origin);
  if (request.origin !== origin) return false;
  const path = request.pathname;
  if (storedApis.has(path)) return true;
  if (/^\/api\/daily\/\d{4}-\d{2}-\d{2}$/.test(path)) return request.search === "";
  if (/^\/api\/daily\/\d{4}-\d{2}-\d{2}\/stocks\/\d{6}$/.test(path)) return true;
  return path === "/" || path === "/archive" || path === "/health" || path === "/icon.svg" ||
    path.startsWith("/_next/static/") ||
    /^\/daily\/\d{4}-\d{2}-\d{2}(?:\/(?:main|candidates|observations|stocks(?:\/\d{6})?))?$/.test(path);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const snapshot = process.argv[2];
  if (!snapshot) throw new Error("Pass a development SQLite snapshot path.");
  const database = resolve(snapshot);
  await access(database);
  const port = Number(process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT ?? defaultPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Pass a valid loopback preview port.");
  const origin = `http://${host}:${port}`;
  const directory = fileURLToPath(new URL("..", import.meta.url));
  const { default: next } = await import("next");
  process.chdir(directory);
  process.env.STOCK_MONITOR_DB_PATH = database;
  process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW = "1";
  process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT = String(port);
  const app = next({ dev: false, dir: directory, hostname: host, port });
  await app.prepare();
  const handle = app.getRequestHandler();
  createServer((request, response) => {
    if (!isStoredPreviewRequest(request, port)) {
      response.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end("읽기 전용 미리보기에서는 저장 자료만 사용할 수 있습니다.");
      return;
    }
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end("미리보기를 열 수 없습니다.");
    });
  }).listen(port, host, () => console.log(`Stored candidate tracking preview: ${origin}`));
}
