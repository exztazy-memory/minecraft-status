/**
 * Local Node.js 22+ server (uses built-in node:sqlite & node:http, zero npm dependencies).
 * Mirrors the Cloudflare Worker API, caching, rate limiting, and security headers exactly.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  loadConfig,
  pollServer,
  computeStatsFromRows,
  createRateLimiter,
  buildSecurityHeaders,
  VALID_RANGES,
} from "../shared/core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const SCHEMA_PATH = path.join(ROOT_DIR, "schema.sql");
const DATA_DIR = path.join(ROOT_DIR, "data");
const DB_PATH = path.join(DATA_DIR, "status.sqlite");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};

const config = loadConfig(process.env);
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.BIND_HOST || "127.0.0.1";

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(fs.readFileSync(SCHEMA_PATH, "utf8"));

const rateLimit = createRateLimiter({
  maxRequests: config.rateLimitMax,
  windowMs: config.rateLimitWindowMs,
});

const stmts = {
  insertCheck: db.prepare(`
    INSERT INTO status_checks (
      checked_at, overall_status, java_status, bedrock_status,
      java_players_online, java_players_max,
      bedrock_players_online, bedrock_players_max,
      total_players_online, total_players_max,
      java_ping_ms, bedrock_ping_ms,
      java_version, bedrock_version, is_stale
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  upsertState: db.prepare(`
    INSERT INTO server_state (id, payload_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      payload_json = excluded.payload_json,
      updated_at = excluded.updated_at
  `),
  readState: db.prepare("SELECT payload_json FROM server_state WHERE id = 1"),
  selectRange: db.prepare(`
    SELECT checked_at, overall_status, java_status, bedrock_status,
           total_players_online, total_players_max, java_ping_ms, bedrock_ping_ms
    FROM status_checks
    WHERE checked_at >= ?
    ORDER BY checked_at ASC
    LIMIT 5000
  `),
  selectUptime: db.prepare(`
    SELECT
      COUNT(*) AS total_valid,
      SUM(CASE WHEN overall_status = 'ONLINE' THEN 1 ELSE 0 END) AS total_online
    FROM status_checks
    WHERE checked_at >= ? AND overall_status != 'UNKNOWN'
  `),
  selectHistory: db.prepare(`
    SELECT checked_at, overall_status, java_status, bedrock_status, total_players_online
    FROM status_checks
    ORDER BY checked_at DESC
    LIMIT 48
  `),
  pruneOld: db.prepare("DELETE FROM status_checks WHERE checked_at < ?"),
};

let cachedSnapshot = null;
let cachedAt = 0;
let inFlightPoll = null;

function readLastState() {
  const row = stmts.readState.get();
  if (!row?.payload_json) return null;
  try {
    return JSON.parse(row.payload_json);
  } catch {
    return null;
  }
}

function saveSnapshot(snapshot) {
  stmts.insertCheck.run(
    snapshot.checkedAt,
    snapshot.overallStatus,
    snapshot.java.status,
    snapshot.bedrock.status,
    snapshot.java.playersOnline,
    snapshot.java.playersMax,
    snapshot.bedrock.playersOnline,
    snapshot.bedrock.playersMax,
    snapshot.players.online,
    snapshot.players.max,
    snapshot.java.pingMs,
    snapshot.bedrock.pingMs,
    snapshot.java.version,
    snapshot.bedrock.version,
    snapshot.stale ? 1 : 0
  );

  if (!snapshot.allApiFailed) {
    stmts.upsertState.run(JSON.stringify(snapshot), snapshot.checkedAt);
  }

  if (Math.random() < 0.02) {
    stmts.pruneOld.run(Date.now() - 35 * 24 * 60 * 60 * 1000);
  }
}

async function getOrPollStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedSnapshot && now - cachedAt < config.cacheTtlMs) {
    return cachedSnapshot;
  }
  if (inFlightPoll) return inFlightPoll;

  inFlightPoll = (async () => {
    try {
      const fresh = await pollServer(config, fetch);
      if (fresh.allApiFailed) {
        const lastKnown = cachedSnapshot || readLastState();
        if (lastKnown) {
          const fallback = {
            ...lastKnown,
            stale: true,
            staleReason: "UPSTREAM_UNAVAILABLE",
            nextCheckAt: now + config.cacheTtlMs,
          };
          cachedSnapshot = fallback;
          cachedAt = now;
          saveSnapshot(fresh);
          return fallback;
        }
      }
      cachedSnapshot = fresh;
      cachedAt = now;
      saveSnapshot(fresh);
      return fresh;
    } finally {
      inFlightPoll = null;
    }
  })();

  return inFlightPoll;
}

function getStats(range) {
  const now = Date.now();
  const ms24h = 24 * 60 * 60 * 1000;
  const chartSince = now - (range === "30d" ? 30 * ms24h : range === "7d" ? 7 * ms24h : ms24h);

  const rows24h = stmts.selectRange.all(chartSince);
  const uptime7dRow = stmts.selectUptime.get(now - 7 * ms24h);
  const uptime30dRow = stmts.selectUptime.get(now - 30 * ms24h);
  const historyRows = stmts.selectHistory.all();

  return {
    range,
    ...computeStatsFromRows({ rows24h, uptime7dRow, uptime30dRow, historyRows }),
  };
}

function sendJson(res, statusCode, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function serveStatic(res, reqPath, secHeaders) {
  let cleanPath = reqPath === "/" ? "/index.html" : reqPath;
  try {
    cleanPath = decodeURIComponent(cleanPath);
  } catch {
    res.writeHead(400, secHeaders);
    res.end("Bad Request");
    return;
  }

  const normalized = path.normalize(cleanPath).replace(/^(\.\.(\/|\\|$))+/, "");
  const filePath = path.resolve(PUBLIC_DIR, `.${normalized}`);

  // Prevent path traversal outside PUBLIC_DIR
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403, secHeaders);
    res.end("Forbidden");
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, secHeaders);
    res.end("Not Found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const content = fs.readFileSync(filePath);

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": content.length,
    "Cache-Control": "no-cache",
    ...secHeaders,
  });
  res.end(content);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const isApi = url.pathname.startsWith("/api/");
  const secHeaders = buildSecurityHeaders({
    isApi,
    allowedOrigin: config.allowedOrigin,
    isHttps: false,
  });

  if (req.method === "OPTIONS" && isApi) {
    res.writeHead(204, secHeaders);
    res.end();
    return;
  }

  if (isApi) {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "Method not allowed" }, { ...secHeaders, Allow: "GET, OPTIONS" });
      return;
    }

    const clientIp = req.socket.remoteAddress || "unknown";
    const rate = rateLimit(clientIp);
    const rateHeaders = {
      "X-RateLimit-Limit": String(config.rateLimitMax),
      "X-RateLimit-Remaining": String(rate.remaining),
    };

    if (!rate.allowed) {
      sendJson(
        res,
        429,
        { error: "Too many requests. Please slow down." },
        { ...secHeaders, ...rateHeaders, "Retry-After": String(rate.retryAfterSec) }
      );
      return;
    }

    try {
      if (url.pathname === "/api/health") {
        sendJson(res, 200, { ok: true }, { ...secHeaders, ...rateHeaders });
        return;
      }

      if (url.pathname === "/api/status") {
        if (url.search && url.search.length > 0) {
          sendJson(res, 400, { error: "Query parameters are not allowed" }, { ...secHeaders, ...rateHeaders });
          return;
        }
        const status = await getOrPollStatus();
        const ttlSec = Math.floor(config.cacheTtlMs / 1000);
        sendJson(res, 200, status, {
          ...secHeaders,
          ...rateHeaders,
          "Cache-Control": `public, max-age=${ttlSec}`,
        });
        return;
      }

      if (url.pathname === "/api/stats") {
        for (const key of url.searchParams.keys()) {
          if (key !== "range") {
            sendJson(res, 400, { error: "Invalid query parameter" }, { ...secHeaders, ...rateHeaders });
            return;
          }
        }
        const range = url.searchParams.get("range") || "24h";
        if (!VALID_RANGES.has(range)) {
          sendJson(res, 400, { error: "Invalid range parameter" }, { ...secHeaders, ...rateHeaders });
          return;
        }
        sendJson(res, 200, getStats(range), {
          ...secHeaders,
          ...rateHeaders,
          "Cache-Control": "public, max-age=30",
        });
        return;
      }

      sendJson(res, 404, { error: "Not found" }, { ...secHeaders, ...rateHeaders });
    } catch {
      sendJson(res, 502, { error: "Temporary server error" }, { ...secHeaders, ...rateHeaders });
    }
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, secHeaders);
    res.end("Method Not Allowed");
    return;
  }

  serveStatic(res, url.pathname, secHeaders);
});

// Background single poller every CACHE_TTL (default 30s)
getOrPollStatus({ force: true }).catch(() => {});
const pollInterval = setInterval(() => {
  getOrPollStatus({ force: true }).catch(() => {});
}, Math.max(30000, config.cacheTtlMs));
pollInterval.unref?.();

server.listen(PORT, HOST, () => {
  console.log(`Minecraft Status Monitor running at http://${HOST}:${PORT}`);
  console.log(`Monitoring ${config.host} (Java :${config.javaPort}, Bedrock :${config.bedrockPort})`);
});
