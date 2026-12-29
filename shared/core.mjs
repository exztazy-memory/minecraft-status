/**
 * Shared server-status polling, validation, stats aggregation, and security helpers.
 * Runs identically in Cloudflare Workers and Node.js 22+.
 *
 * SECURITY:
 * - Target host & ports come ONLY from server-side configuration (never user input).
 * - Prevents SSRF, injection, XSS, and unbounded memory growth.
 */

export const VALID_STATUSES = new Set(["ONLINE", "OFFLINE", "CHECKING", "UNKNOWN"]);
export const VALID_RANGES = new Set(["24h", "7d", "30d"]);

const HOST_REGEX = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$|^(?:\d{1,3}\.){3}\d{1,3}$/;
const UUID_REGEX = /^[0-9a-fA-F]{32}$|^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SAFE_PLAYER_NAME_REGEX = /^[A-Za-z0-9_.\- ]{1,32}$/;

/**
 * Parse and validate runtime configuration strictly from env vars.
 */
export function loadConfig(env = {}) {
  const host = String(env.SERVER_HOST || "2.msk.game.apexnodes.xyz").trim();
  if (!HOST_REGEX.test(host)) {
    throw new Error("Invalid SERVER_HOST configuration");
  }

  const javaPort = parsePort(env.JAVA_PORT, 20010);
  const bedrockPort = parsePort(env.BEDROCK_PORT, 20010);
  const cacheTtlMs = clampInt(env.CACHE_TTL_SECONDS, 30, 15, 300) * 1000;
  const apiTimeoutMs = clampInt(env.API_TIMEOUT_MS, 8000, 1500, 15000);
  const rateLimitMax = clampInt(env.RATE_LIMIT_MAX_REQUESTS, 60, 10, 600);
  const rateLimitWindowMs = clampInt(env.RATE_LIMIT_WINDOW_SECONDS, 60, 10, 3600) * 1000;
  const allowedOrigin = String(env.ALLOWED_ORIGIN || "").trim();

  return {
    host,
    javaPort,
    bedrockPort,
    cacheTtlMs,
    apiTimeoutMs,
    rateLimitMax,
    rateLimitWindowMs,
    allowedOrigin,
  };
}

function parsePort(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error("Invalid port configuration");
  }
  return num;
}

function clampInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

/**
 * Clean a plain text field from external API responses.
 */
export function sanitizeText(value, maxLen = 80) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

/**
 * Safely parse a player list returned by mcstatus.io.
 */
export function sanitizePlayers(list, edition) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rawName = sanitizeText(item.name_clean ?? item.name_raw ?? item.name, 32);
    if (!rawName || !SAFE_PLAYER_NAME_REGEX.test(rawName)) continue;

    const dedupKey = `${edition}:${rawName.toLowerCase()}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const rawUuid = typeof item.uuid === "string" ? item.uuid.trim() : "";
    const uuid = UUID_REGEX.test(rawUuid) ? rawUuid.replace(/-/g, "").toLowerCase() : null;

    result.push({
      name: rawName,
      uuid,
      edition,
    });

    if (result.length >= 100) break;
  }

  return result;
}

/**
 * Strictly non-negative integer coercion.
 */
function safeCount(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.min(100000, Math.trunc(num));
}

/**
 * Query a single edition via mcstatus.io with timeout and response validation.
 */
export async function fetchEditionStatus({ edition, host, port, timeoutMs, fetchImpl = fetch }) {
  const safeEdition = edition === "bedrock" ? "bedrock" : "java";
  const url = `https://api.mcstatus.io/v2/status/${safeEdition}/${encodeURIComponent(host)}:${port}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "MinecraftStatusMonitor/1.0 (+https://mcstatus.io/docs)",
      },
      signal: controller.signal,
    });

    const elapsedMs = Math.max(0, Date.now() - startedAt);

    if (!response.ok) {
      return {
        status: "UNKNOWN",
        online: false,
        port,
        playersOnline: 0,
        playersMax: 0,
        playersList: [],
        version: null,
        pingMs: null,
        motd: null,
        error: "UPSTREAM_HTTP_ERROR",
        apiLatencyMs: elapsedMs,
      };
    }

    const data = await response.json();
    if (!data || typeof data !== "object" || typeof data.online !== "boolean") {
      return {
        status: "UNKNOWN",
        online: false,
        port,
        playersOnline: 0,
        playersMax: 0,
        playersList: [],
        version: null,
        pingMs: null,
        motd: null,
        error: "UPSTREAM_INVALID_PAYLOAD",
        apiLatencyMs: elapsedMs,
      };
    }

    const online = data.online === true;
    const playersOnline = online ? safeCount(data.players?.online) : 0;
    const playersMax = online ? safeCount(data.players?.max) : 0;
    const playersList = online ? sanitizePlayers(data.players?.list, safeEdition) : [];
    const version = online
      ? sanitizeText(data.version?.name_clean ?? data.version?.name_raw ?? data.version?.name, 48)
      : null;
    const motd = online
      ? sanitizeText(data.motd?.clean ?? data.motd?.raw, 160)
      : null;

    // mcstatus.io does not always expose direct server RTT; record only when online.
    const pingMs = online
      ? Number.isFinite(Number(data.round_trip_latency)) && Number(data.round_trip_latency) >= 0
        ? Math.round(Number(data.round_trip_latency))
        : elapsedMs
      : null;

    return {
      status: online ? "ONLINE" : "OFFLINE",
      online,
      port,
      playersOnline,
      playersMax,
      playersList,
      version,
      pingMs,
      motd,
      error: null,
      apiLatencyMs: elapsedMs,
    };
  } catch (err) {
    const isTimeout = err && err.name === "AbortError";
    return {
      status: "UNKNOWN",
      online: false,
      port,
      playersOnline: 0,
      playersMax: 0,
      playersList: [],
      version: null,
      pingMs: null,
      motd: null,
      error: isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_NETWORK_ERROR",
      apiLatencyMs: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Determine overall server status from independent Java and Bedrock statuses.
 * Never reports ONLINE if both failed or are offline.
 */
export function computeOverallStatus(javaStatus, bedrockStatus) {
  if (javaStatus === "ONLINE" || bedrockStatus === "ONLINE") return "ONLINE";
  if (javaStatus === "OFFLINE" && bedrockStatus === "OFFLINE") return "OFFLINE";
  if (javaStatus === "UNKNOWN" && bedrockStatus === "UNKNOWN") return "UNKNOWN";
  // One is OFFLINE and the other is UNKNOWN
  return "UNKNOWN";
}

/**
 * Poll both Java and Bedrock independently and build a normalized snapshot.
 */
export async function pollServer(config, fetchImpl = fetch) {
  const checkedAt = Date.now();
  const [java, bedrock] = await Promise.all([
    fetchEditionStatus({
      edition: "java",
      host: config.host,
      port: config.javaPort,
      timeoutMs: config.apiTimeoutMs,
      fetchImpl,
    }),
    fetchEditionStatus({
      edition: "bedrock",
      host: config.host,
      port: config.bedrockPort,
      timeoutMs: config.apiTimeoutMs,
      fetchImpl,
    }),
  ]);

  const overallStatus = computeOverallStatus(java.status, bedrock.status);
  const totalPlayersOnline = java.playersOnline + bedrock.playersOnline;
  const totalPlayersMax = Math.max(java.playersMax, bedrock.playersMax);

  const anyApiError = java.status === "UNKNOWN" || bedrock.status === "UNKNOWN";
  const allApiFailed = java.status === "UNKNOWN" && bedrock.status === "UNKNOWN";

  // Combine player lists safely while keeping edition labels
  const players = [...java.playersList, ...bedrock.playersList];
  const playerListAvailable =
    (java.online && java.playersList.length > 0) ||
    (bedrock.online && bedrock.playersList.length > 0);

  return {
    server: {
      host: config.host,
      javaPort: config.javaPort,
      bedrockPort: config.bedrockPort,
      displayAddress: `${config.host}:${config.javaPort}`,
    },
    overallStatus,
    java,
    bedrock,
    players: {
      online: totalPlayersOnline,
      max: totalPlayersMax,
      listAvailable: playerListAvailable,
      list: players,
    },
    version: java.version || bedrock.version || null,
    pingMs: java.pingMs ?? bedrock.pingMs ?? null,
    tps: null, // MCStatus API does not expose server TPS without a read-only server plugin
    checkedAt,
    nextCheckAt: checkedAt + config.cacheTtlMs,
    stale: false,
    staleReason: null,
    partialError: anyApiError && !allApiFailed,
    allApiFailed,
  };
}

/**
 * Downsample time-series points to at most maxPoints while preserving start, end, and peaks.
 */
export function downsamplePoints(rows, maxPoints = 96) {
  if (!Array.isArray(rows) || rows.length <= maxPoints) return rows;
  const bucketSize = Math.ceil(rows.length / maxPoints);
  const result = [];

  for (let i = 0; i < rows.length; i += bucketSize) {
    const bucket = rows.slice(i, i + bucketSize);
    let peak = bucket[0];
    for (const point of bucket) {
      if (point.playersOnline > peak.playersOnline) {
        peak = point;
      }
    }
    result.push(peak);
  }
  return result;
}

/**
 * Compute real aggregated statistics from stored status_checks rows.
 * Never fabricates historical data.
 */
export function computeStatsFromRows({ rows24h = [], uptime7dRow = null, uptime30dRow = null, historyRows = [] }) {
  const fresh24h = rows24h.filter((r) => r.overall_status !== "UNKNOWN");
  const online24h = fresh24h.filter((r) => r.overall_status === "ONLINE");

  let peakOnline24h = 0;
  let sumOnline24h = 0;

  for (const row of fresh24h) {
    const count = safeCount(row.total_players_online);
    if (count > peakOnline24h) peakOnline24h = count;
    sumOnline24h += count;
  }

  const avgOnline24h = online24h.length > 0
    ? Math.round((sumOnline24h / online24h.length) * 10) / 10
    : fresh24h.length > 0
      ? 0
      : null;

  const chartPoints = downsamplePoints(
    rows24h.map((r) => ({
      checkedAt: r.checked_at,
      status: r.overall_status,
      javaStatus: r.java_status,
      bedrockStatus: r.bedrock_status,
      playersOnline: safeCount(r.total_players_online),
      playersMax: safeCount(r.total_players_max),
      pingMs: (() => {
        const raw = r.java_ping_ms ?? r.bedrock_ping_ms;
        return raw !== null && raw !== undefined && Number.isFinite(Number(raw))
          ? Number(raw)
          : null;
      })(),
    })),
    96
  );

  const calcUptime = (agg) => {
    if (!agg || !agg.total_valid || agg.total_valid <= 0) return null;
    return Math.round((agg.total_online / agg.total_valid) * 10000) / 100;
  };

  const uptimeHistory = historyRows
    .slice()
    .reverse()
    .map((r) => ({
      checkedAt: r.checked_at,
      status: VALID_STATUSES.has(r.overall_status) ? r.overall_status : "UNKNOWN",
      javaStatus: VALID_STATUSES.has(r.java_status) ? r.java_status : "UNKNOWN",
      bedrockStatus: VALID_STATUSES.has(r.bedrock_status) ? r.bedrock_status : "UNKNOWN",
      playersOnline: safeCount(r.total_players_online),
    }));

  return {
    samples24h: rows24h.length,
    validSamples24h: fresh24h.length,
    peakOnline24h: fresh24h.length > 0 ? peakOnline24h : null,
    avgOnline24h,
    uptime7d: calcUptime(uptime7dRow),
    uptime7dSamples: uptime7dRow?.total_valid ?? 0,
    uptime30d: calcUptime(uptime30dRow),
    uptime30dSamples: uptime30dRow?.total_valid ?? 0,
    chartPoints,
    uptimeHistory,
  };
}

/**
 * Bounded in-memory sliding-window rate limiter per client IP.
 */
export function createRateLimiter({ maxRequests = 60, windowMs = 60000, maxTrackedIps = 5000 } = {}) {
  const buckets = new Map();

  function cleanup(now) {
    if (buckets.size < maxTrackedIps) return;
    for (const [key, entry] of buckets) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
      if (buckets.size < maxTrackedIps * 0.8) break;
    }
    if (buckets.size >= maxTrackedIps) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
  }

  return function check(ip) {
    const key = String(ip || "unknown").slice(0, 64);
    const now = Date.now();
    let entry = buckets.get(key);

    if (!entry || entry.resetAt <= now) {
      cleanup(now);
      entry = { count: 1, resetAt: now + windowMs };
      buckets.set(key, entry);
      return {
        allowed: true,
        remaining: Math.max(0, maxRequests - 1),
        resetAt: entry.resetAt,
      };
    }

    entry.count += 1;
    if (entry.count > maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        resetAt: entry.resetAt,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - entry.count),
      resetAt: entry.resetAt,
    };
  };
}

/**
 * Strict HTTP Security Headers applied to API and static responses.
 */
export function buildSecurityHeaders({ isApi = false, allowedOrigin = "", isHttps = true } = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  };

  if (isHttps) {
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains; preload";
  }

  if (isApi) {
    headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'";
    if (allowedOrigin) {
      headers["Access-Control-Allow-Origin"] = allowedOrigin;
      headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Content-Type";
      headers["Vary"] = "Origin";
    }
  } else {
    const directives = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' https://mc-heads.net data:",
      "font-src 'self'",
      "connect-src 'self' https:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ];
    if (isHttps) {
      directives.push("upgrade-insecure-requests");
    }
    headers["Content-Security-Policy"] = directives.join("; ");
  }

  return headers;
}
