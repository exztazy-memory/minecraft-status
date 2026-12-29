/**
 * Cloudflare Worker backend for Minecraft Server Status Monitor.
 * - Single-flight polling with in-memory + HTTP caching
 * - Cloudflare D1 storage with strictly parameterized SQL
 * - Cron Trigger support for continuous real uptime history
 * - Strict Security Headers, Rate Limiting, and Zero-SSRF design
 */

import {
  loadConfig,
  pollServer,
  computeStatsFromRows,
  createRateLimiter,
  buildSecurityHeaders,
  VALID_RANGES,
} from "../../shared/core.mjs";

let cachedSnapshot = null;
let cachedAt = 0;
let inFlightPoll = null;
let rateLimiter = null;

function getRateLimiter(config) {
  if (!rateLimiter) {
    rateLimiter = createRateLimiter({
      maxRequests: config.rateLimitMax,
      windowMs: config.rateLimitWindowMs,
    });
  }
  return rateLimiter;
}

function jsonResponse(body, status, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

async function readLastStateFromDb(db) {
  if (!db) return null;
  const row = await db
    .prepare("SELECT payload_json, updated_at FROM server_state WHERE id = 1")
    .first();
  if (!row || !row.payload_json) return null;
  try {
    return JSON.parse(row.payload_json);
  } catch {
    return null;
  }
}

async function persistSnapshot(db, snapshot) {
  if (!db || !snapshot) return;

  const insertCheck = db
    .prepare(
      `INSERT INTO status_checks (
        checked_at, overall_status, java_status, bedrock_status,
        java_players_online, java_players_max,
        bedrock_players_online, bedrock_players_max,
        total_players_online, total_players_max,
        java_ping_ms, bedrock_ping_ms,
        java_version, bedrock_version, is_stale
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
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

  // Save latest non-stale snapshot as last known good state
  const statements = [insertCheck];
  if (!snapshot.allApiFailed) {
    statements.push(
      db
        .prepare(
          `INSERT INTO server_state (id, payload_json, updated_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`
        )
        .bind(JSON.stringify(snapshot), snapshot.checkedAt)
    );
  }

  // Prune rows older than 35 days periodically (approx 1% of writes)
  if (Math.random() < 0.01) {
    const cutoff = Date.now() - 35 * 24 * 60 * 60 * 1000;
    statements.push(
      db.prepare("DELETE FROM status_checks WHERE checked_at < ?").bind(cutoff)
    );
  }

  await db.batch(statements);
}

async function getOrPollStatus(config, db, { force = false } = {}) {
  const now = Date.now();
  if (!force && cachedSnapshot && now - cachedAt < config.cacheTtlMs) {
    return cachedSnapshot;
  }

  if (inFlightPoll) {
    return inFlightPoll;
  }

  inFlightPoll = (async () => {
    try {
      const fresh = await pollServer(config, fetch);

      // If all upstream API calls failed, fall back to last known state marked as stale
      if (fresh.allApiFailed) {
        const lastKnown = cachedSnapshot || (await readLastStateFromDb(db));
        if (lastKnown) {
          const fallback = {
            ...lastKnown,
            stale: true,
            staleReason: "UPSTREAM_UNAVAILABLE",
            overallStatus: lastKnown.overallStatus || "UNKNOWN",
            nextCheckAt: now + config.cacheTtlMs,
          };
          cachedSnapshot = fallback;
          cachedAt = now;
          await persistSnapshot(db, fresh).catch(() => {});
          return fallback;
        }
      }

      cachedSnapshot = fresh;
      cachedAt = now;
      await persistSnapshot(db, fresh).catch(() => {});
      return fresh;
    } finally {
      inFlightPoll = null;
    }
  })();

  return inFlightPoll;
}

async function fetchStats(db, range) {
  if (!db) {
    return computeStatsFromRows({});
  }

  const now = Date.now();
  const ms24h = 24 * 60 * 60 * 1000;
  const ms7d = 7 * ms24h;
  const ms30d = 30 * ms24h;

  const chartWindowMs = range === "30d" ? ms30d : range === "7d" ? ms7d : ms24h;
  const chartSince = now - chartWindowMs;
  const since7d = now - ms7d;
  const since30d = now - ms30d;

  const [rows24hRes, uptime7dRow, uptime30dRow, historyRes] = await Promise.all([
    db
      .prepare(
        `SELECT checked_at, overall_status, java_status, bedrock_status,
                total_players_online, total_players_max, java_ping_ms, bedrock_ping_ms
         FROM status_checks
         WHERE checked_at >= ?
         ORDER BY checked_at ASC
         LIMIT 5000`
      )
      .bind(chartSince)
      .all(),
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_valid,
           SUM(CASE WHEN overall_status = 'ONLINE' THEN 1 ELSE 0 END) AS total_online
         FROM status_checks
         WHERE checked_at >= ? AND overall_status != 'UNKNOWN'`
      )
      .bind(since7d)
      .first(),
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_valid,
           SUM(CASE WHEN overall_status = 'ONLINE' THEN 1 ELSE 0 END) AS total_online
         FROM status_checks
         WHERE checked_at >= ? AND overall_status != 'UNKNOWN'`
      )
      .bind(since30d)
      .first(),
    db
      .prepare(
        `SELECT checked_at, overall_status, java_status, bedrock_status, total_players_online
         FROM status_checks
         ORDER BY checked_at DESC
         LIMIT 48`
      )
      .all(),
  ]);

  return {
    range,
    ...computeStatsFromRows({
      rows24h: rows24hRes?.results || [],
      uptime7dRow,
      uptime30dRow,
      historyRows: historyRes?.results || [],
    }),
  };
}

export default {
  async fetch(request, env, ctx) {
    let config;
    try {
      config = loadConfig(env);
    } catch {
      return jsonResponse({ error: "Service misconfigured" }, 500, buildSecurityHeaders({ isApi: true }));
    }

    const url = new URL(request.url);
    const isApi = url.pathname.startsWith("/api/");
    const secHeaders = buildSecurityHeaders({
      isApi,
      allowedOrigin: config.allowedOrigin,
    });

    if (request.method === "OPTIONS" && isApi) {
      return new Response(null, { status: 204, headers: secHeaders });
    }

    if (isApi) {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, {
          ...secHeaders,
          Allow: "GET, OPTIONS",
        });
      }

      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const rate = getRateLimiter(config)(clientIp);
      const rateHeaders = {
        "X-RateLimit-Limit": String(config.rateLimitMax),
        "X-RateLimit-Remaining": String(rate.remaining),
      };

      if (!rate.allowed) {
        return jsonResponse(
          { error: "Too many requests. Please slow down." },
          429,
          {
            ...secHeaders,
            ...rateHeaders,
            "Retry-After": String(rate.retryAfterSec),
          }
        );
      }

      try {
        if (url.pathname === "/api/health") {
          return jsonResponse({ ok: true }, 200, { ...secHeaders, ...rateHeaders });
        }

        if (url.pathname === "/api/status") {
          // Reject any user-supplied query params (strictly zero-SSRF)
          if (url.search && url.search.length > 0) {
            return jsonResponse({ error: "Query parameters are not allowed" }, 400, {
              ...secHeaders,
              ...rateHeaders,
            });
          }

          const status = await getOrPollStatus(config, env.DB);
          const ttlSec = Math.floor(config.cacheTtlMs / 1000);
          return jsonResponse(status, 200, {
            ...secHeaders,
            ...rateHeaders,
            "Cache-Control": `public, max-age=${ttlSec}, s-maxage=${ttlSec}`,
          });
        }

        if (url.pathname === "/api/stats") {
          const allowedKeys = new Set(["range"]);
          for (const key of url.searchParams.keys()) {
            if (!allowedKeys.has(key)) {
              return jsonResponse({ error: "Invalid query parameter" }, 400, {
                ...secHeaders,
                ...rateHeaders,
              });
            }
          }
          const range = url.searchParams.get("range") || "24h";
          if (!VALID_RANGES.has(range)) {
            return jsonResponse({ error: "Invalid range parameter" }, 400, {
              ...secHeaders,
              ...rateHeaders,
            });
          }

          const stats = await fetchStats(env.DB, range);
          return jsonResponse(stats, 200, {
            ...secHeaders,
            ...rateHeaders,
            "Cache-Control": "public, max-age=30, s-maxage=30",
          });
        }

        return jsonResponse({ error: "Not found" }, 404, { ...secHeaders, ...rateHeaders });
      } catch {
        return jsonResponse({ error: "Temporary server error" }, 502, {
          ...secHeaders,
          ...rateHeaders,
        });
      }
    }

    // Serve static frontend assets via Cloudflare Workers Assets binding
    if (env.ASSETS) {
      const assetResp = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResp.headers);
      for (const [k, v] of Object.entries(secHeaders)) {
        headers.set(k, v);
      }
      return new Response(assetResp.body, {
        status: assetResp.status,
        headers,
      });
    }

    return new Response("Not Found", { status: 404, headers: secHeaders });
  },

  async scheduled(_controller, env, ctx) {
    try {
      const config = loadConfig(env);
      ctx.waitUntil(getOrPollStatus(config, env.DB, { force: true }));
    } catch {
      // Errors are intentionally swallowed in scheduled handler to prevent leaking internals
    }
  },
};
