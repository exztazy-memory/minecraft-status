-- Cloudflare D1 / SQLite schema for Minecraft Server Status Monitor
-- All writes and reads use strictly parameterized queries.

CREATE TABLE IF NOT EXISTS status_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checked_at INTEGER NOT NULL,           -- Unix timestamp in milliseconds
  overall_status TEXT NOT NULL,          -- ONLINE | OFFLINE | UNKNOWN
  java_status TEXT NOT NULL,             -- ONLINE | OFFLINE | UNKNOWN
  bedrock_status TEXT NOT NULL,          -- ONLINE | OFFLINE | UNKNOWN
  java_players_online INTEGER NOT NULL DEFAULT 0,
  java_players_max INTEGER NOT NULL DEFAULT 0,
  bedrock_players_online INTEGER NOT NULL DEFAULT 0,
  bedrock_players_max INTEGER NOT NULL DEFAULT 0,
  total_players_online INTEGER NOT NULL DEFAULT 0,
  total_players_max INTEGER NOT NULL DEFAULT 0,
  java_ping_ms INTEGER,
  bedrock_ping_ms INTEGER,
  java_version TEXT,
  bedrock_version TEXT,
  is_stale INTEGER NOT NULL DEFAULT 0    -- 0 = fresh API result, 1 = fallback after API error
);

CREATE INDEX IF NOT EXISTS idx_status_checks_checked_at
  ON status_checks (checked_at DESC);

CREATE TABLE IF NOT EXISTS server_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
