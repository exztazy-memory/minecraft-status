/**
 * 24/7 Minecraft status change notifier for GitHub Actions.
 * Sends Telegram and/or Discord alerts ONLY when server status changes (ONLINE <-> OFFLINE).
 *
 * SECURITY:
 * - Reads all secrets strictly from environment variables (GitHub Secrets).
 * - Never logs tokens, webhook URLs, or sensitive data.
 * - Uses strict request timeouts.
 */

import fs from "node:fs";
import path from "node:path";

const HOST = String(process.env.SERVER_HOST || "2.msk.game.apexnodes.xyz").trim();
const JAVA_PORT = Number(process.env.JAVA_PORT || 20010);
const BEDROCK_PORT = Number(process.env.BEDROCK_PORT || 20010);
const SERVER_NAME = String(process.env.SERVER_NAME || "ApexNodes Craft").trim();
const SITE_URL = String(process.env.SITE_URL || "https://exztazy-memory.github.io/minecraft-status/").trim();

const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "").trim();
const DISCORD_WEBHOOK_URL = String(process.env.DISCORD_WEBHOOK_URL || "").trim();
const FORCE_TEST = process.env.FORCE_TEST === "true";

const STATE_DIR = path.resolve(process.cwd(), ".notify-state");
const STATE_FILE = path.join(STATE_DIR, "state.json");

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function checkEdition(edition, port) {
  try {
    const url = `https://api.mcstatus.io/v2/status/${edition}/${encodeURIComponent(HOST)}:${port}`;
    const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return { status: "UNKNOWN", playersOnline: 0, playersMax: 0 };
    const data = await res.json();
    if (!data || typeof data.online !== "boolean") {
      return { status: "UNKNOWN", playersOnline: 0, playersMax: 0 };
    }
    return {
      status: data.online ? "ONLINE" : "OFFLINE",
      playersOnline: data.online ? Number(data.players?.online) || 0 : 0,
      playersMax: data.online ? Number(data.players?.max) || 0 : 0,
    };
  } catch {
    return { status: "UNKNOWN", playersOnline: 0, playersMax: 0 };
  }
}

function readPreviousState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (raw && (raw.status === "ONLINE" || raw.status === "OFFLINE")) {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

function writeState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state), "utf8");
}

async function sendTelegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text,
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [{ text: "🌐 Открыть сайт", url: SITE_URL }],
        ],
      },
    }),
  });
  if (!res.ok) {
    console.error(`Telegram notify failed: HTTP ${res.status}`);
  } else {
    console.log("Telegram notification sent.");
  }
}

async function sendDiscord(text) {
  if (!DISCORD_WEBHOOK_URL) return;
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(DISCORD_WEBHOOK_URL)) {
    console.error("Invalid Discord webhook URL format.");
    return;
  }
  const res = await fetchWithTimeout(DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: text }),
  });
  if (!res.ok) {
    console.error(`Discord notify failed: HTTP ${res.status}`);
  } else {
    console.log("Discord notification sent.");
  }
}

async function main() {
  const [java, bedrock] = await Promise.all([
    checkEdition("java", JAVA_PORT),
    checkEdition("bedrock", BEDROCK_PORT),
  ]);

  const currentStatus =
    java.status === "ONLINE" || bedrock.status === "ONLINE"
      ? "ONLINE"
      : java.status === "OFFLINE" && bedrock.status === "OFFLINE"
        ? "OFFLINE"
        : "UNKNOWN";

  if (currentStatus === "UNKNOWN") {
    console.log("Status is UNKNOWN due to API error; skipping alert and preserving previous state.");
    return;
  }

  const playersOnline = java.playersOnline + bedrock.playersOnline;
  const playersMax = Math.max(java.playersMax, bedrock.playersMax);
  const prev = readPreviousState();
  const changed = !prev || prev.status !== currentStatus;

  console.log(`Previous: ${prev?.status || "NONE"} -> Current: ${currentStatus} (changed=${changed})`);

  writeState({
    status: currentStatus,
    checkedAt: Date.now(),
  });

  if (!changed && !FORCE_TEST) {
    console.log("No status change; no notification sent.");
    return;
  }

  const hasTargets = Boolean((TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) || DISCORD_WEBHOOK_URL);
  if (!hasTargets) {
    console.log("No Telegram/Discord secrets configured yet. Skipping alert delivery.");
    return;
  }

  const emoji = currentStatus === "ONLINE" ? "🟢" : "🔴";
  const timeStr = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());

  const lines = [
    `${emoji} ${SERVER_NAME}: ${currentStatus}`,
    `Адрес: ${HOST}:${JAVA_PORT}`,
    currentStatus === "ONLINE" ? `Игроки: ${playersOnline} / ${playersMax}` : "Сервер отключился",
    `Время (МСК): ${timeStr}`,
  ];
  const message = lines.join("\n");

  await Promise.all([sendTelegram(message), sendDiscord(message)]);
}

main().catch(() => {
  console.error("Notifier script failed.");
  process.exit(1);
});
