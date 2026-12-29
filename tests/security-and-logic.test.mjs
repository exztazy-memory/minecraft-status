import test from "node:test";
import assert from "node:assert/strict";
import {
  loadConfig,
  computeOverallStatus,
  sanitizePlayers,
  fetchEditionStatus,
  pollServer,
  computeStatsFromRows,
  createRateLimiter,
  buildSecurityHeaders,
} from "../shared/core.mjs";

test("loadConfig validates host and supports separate BEDROCK_PORT", () => {
  const cfg = loadConfig({
    SERVER_HOST: "2.msk.game.apexnodes.xyz",
    JAVA_PORT: "20010",
    BEDROCK_PORT: "19132",
  });
  assert.equal(cfg.host, "2.msk.game.apexnodes.xyz");
  assert.equal(cfg.javaPort, 20010);
  assert.equal(cfg.bedrockPort, 19132);

  assert.throws(() => loadConfig({ SERVER_HOST: "http://127.0.0.1:8080" }));
  assert.throws(() => loadConfig({ JAVA_PORT: "99999" }));
  assert.throws(() => loadConfig({ BEDROCK_PORT: "0" }));
});

test("computeOverallStatus never shows ONLINE when API errors", () => {
  assert.equal(computeOverallStatus("ONLINE", "OFFLINE"), "ONLINE");
  assert.equal(computeOverallStatus("OFFLINE", "ONLINE"), "ONLINE");
  assert.equal(computeOverallStatus("OFFLINE", "OFFLINE"), "OFFLINE");
  assert.equal(computeOverallStatus("UNKNOWN", "UNKNOWN"), "UNKNOWN");
  assert.equal(computeOverallStatus("OFFLINE", "UNKNOWN"), "UNKNOWN");
});

test("sanitizePlayers strips malicious names and invalid UUIDs", () => {
  const players = sanitizePlayers(
    [
      { name_clean: "Steve_01", uuid: "069a79f4-44e9-4726-a5be-fca90e38aaf5" },
      { name_clean: "<script>alert(1)</script>", uuid: "not-a-uuid" },
      { name_clean: "Alex", uuid: "invalid" },
      { name_clean: "steve_01", uuid: "069a79f444e94726a5befca90e38aaf5" },
    ],
    "java"
  );
  assert.equal(players.length, 2);
  assert.equal(players[0].name, "Steve_01");
  assert.equal(players[0].uuid, "069a79f444e94726a5befca90e38aaf5");
  assert.equal(players[1].name, "Alex");
  assert.equal(players[1].uuid, null);
});

test("fetchEditionStatus returns UNKNOWN on HTTP error and timeout", async () => {
  const res500 = await fetchEditionStatus({
    edition: "java",
    host: "2.msk.game.apexnodes.xyz",
    port: 20010,
    timeoutMs: 2000,
    fetchImpl: async () => new Response("error", { status: 500 }),
  });
  assert.equal(res500.status, "UNKNOWN");
  assert.equal(res500.online, false);

  const resAbort = await fetchEditionStatus({
    edition: "bedrock",
    host: "2.msk.game.apexnodes.xyz",
    port: 20010,
    timeoutMs: 2000,
    fetchImpl: async () => {
      const e = new Error("Aborted");
      e.name = "AbortError";
      throw e;
    },
  });
  assert.equal(resAbort.status, "UNKNOWN");
  assert.equal(resAbort.error, "UPSTREAM_TIMEOUT");
});

test("pollServer correctly parses ONLINE Java and OFFLINE Bedrock", async () => {
  const cfg = loadConfig({});
  const mockFetch = async (url) => {
    if (url.includes("/java/")) {
      return new Response(
        JSON.stringify({
          online: true,
          players: {
            online: 2,
            max: 20,
            list: [{ name_clean: "Steve", uuid: "069a79f4-44e9-4726-a5be-fca90e38aaf5" }],
          },
          version: { name_clean: "1.21.4" },
          round_trip_latency: 42,
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ online: false }), { status: 200 });
  };

  const snap = await pollServer(cfg, mockFetch);
  assert.equal(snap.overallStatus, "ONLINE");
  assert.equal(snap.java.status, "ONLINE");
  assert.equal(snap.bedrock.status, "OFFLINE");
  assert.equal(snap.players.online, 2);
  assert.equal(snap.players.max, 20);
  assert.equal(snap.players.list.length, 1);
  assert.equal(snap.pingMs, 42);
  assert.equal(snap.version, "1.21.4");
});

test("computeStatsFromRows computes real uptime & never fabricates empty data", () => {
  const empty = computeStatsFromRows({});
  assert.equal(empty.peakOnline24h, null);
  assert.equal(empty.avgOnline24h, null);
  assert.equal(empty.uptime7d, null);
  assert.equal(empty.uptime30d, null);

  const stats = computeStatsFromRows({
    rows24h: [
      { checked_at: 1000, overall_status: "ONLINE", java_status: "ONLINE", bedrock_status: "OFFLINE", total_players_online: 4, total_players_max: 20 },
      { checked_at: 2000, overall_status: "ONLINE", java_status: "ONLINE", bedrock_status: "OFFLINE", total_players_online: 10, total_players_max: 20 },
      { checked_at: 3000, overall_status: "OFFLINE", java_status: "OFFLINE", bedrock_status: "OFFLINE", total_players_online: 0, total_players_max: 0 },
    ],
    uptime7dRow: { total_valid: 10, total_online: 8 },
    uptime30dRow: { total_valid: 100, total_online: 95 },
    historyRows: [],
  });
  assert.equal(stats.peakOnline24h, 10);
  assert.equal(stats.avgOnline24h, 7);
  assert.equal(stats.uptime7d, 80);
  assert.equal(stats.uptime30d, 95);
});

test("createRateLimiter blocks requests over threshold", () => {
  const check = createRateLimiter({ maxRequests: 2, windowMs: 60000 });
  assert.equal(check("1.2.3.4").allowed, true);
  assert.equal(check("1.2.3.4").allowed, true);
  const blocked = check("1.2.3.4");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(check("5.6.7.8").allowed, true);
});

test("buildSecurityHeaders includes CSP and strict hardening headers", () => {
  const apiHeaders = buildSecurityHeaders({ isApi: true });
  assert.equal(apiHeaders["X-Content-Type-Options"], "nosniff");
  assert.equal(apiHeaders["X-Frame-Options"], "DENY");
  assert.match(apiHeaders["Content-Security-Policy"], /default-src 'none'/);

  const pageHeaders = buildSecurityHeaders({ isApi: false });
  assert.match(pageHeaders["Content-Security-Policy"], /script-src 'self'/);
  assert.match(pageHeaders["Content-Security-Policy"], /frame-ancestors 'none'/);
});
