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
    if (!res.ok) return { status: "UNKNOWN", playersOnline: 0, playersMax: 0, playersList: [], version: null };
    const data = await res.json();
    if (!data || typeof data.online !== "boolean") {
      return { status: "UNKNOWN", playersOnline: 0, playersMax: 0, playersList: [], version: null };
    }
    const online = data.online === true;
    const playersList = online && Array.isArray(data.players?.list)
      ? data.players.list
          .map((p) => String(p?.name_clean || p?.name_raw || p?.name || "").trim())
          .filter(Boolean)
          .slice(0, 20)
      : [];
    return {
      status: online ? "ONLINE" : "OFFLINE",
      playersOnline: online ? Number(data.players?.online) || 0 : 0,
      playersMax: online ? Number(data.players?.max) || 0 : 0,
      playersList,
      version: online ? (data.version?.name_clean || data.version?.name_raw || null) : null,
    };
  } catch {
    return { status: "UNKNOWN", playersOnline: 0, playersMax: 0, playersList: [], version: null };
  }
}

function readPreviousState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (raw && typeof raw === "object") {
      return {
        status: raw.status === "ONLINE" || raw.status === "OFFLINE" ? raw.status : null,
        checkedAt: Number.isFinite(Number(raw.checkedAt)) ? Number(raw.checkedAt) : null,
        lastUpdateId: Number.isFinite(Number(raw.lastUpdateId)) ? Number(raw.lastUpdateId) : 0,
      };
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

async function checkTelegramStartCommand(lastUpdateId) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    return { requested: false, newLastUpdateId: lastUpdateId };
  }
  try {
    const offset = lastUpdateId > 0 ? lastUpdateId + 1 : 0;
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${offset}&timeout=0&limit=50`;
    const res = await fetchWithTimeout(url, { method: "GET" }, 6000);
    if (!res.ok) {
      return { requested: false, newLastUpdateId: lastUpdateId };
    }
    const data = await res.json();
    const updates = Array.isArray(data?.result) ? data.result : [];
    let newLastUpdateId = lastUpdateId;
    let requested = false;

    for (const upd of updates) {
      const uid = Number(upd?.update_id);
      if (Number.isFinite(uid) && uid > newLastUpdateId) {
        newLastUpdateId = uid;
      }
      const msg = upd?.message;
      const chatId = String(msg?.chat?.id ?? "");
      const text = String(msg?.text ?? "").trim();
      // Strictly respond ONLY to /start from the authorized TELEGRAM_CHAT_ID
      if (chatId === TELEGRAM_CHAT_ID && /^\/start(@\S+)?$/i.test(text)) {
        requested = true;
      }
    }

    return { requested, newLastUpdateId };
  } catch {
    return { requested: false, newLastUpdateId: lastUpdateId };
  }
}

function buildStatusMessage({ currentStatus, playersOnline, playersMax, playersList, version }) {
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
  ];

  if (currentStatus === "ONLINE") {
    lines.push(`Игроки: ${playersOnline} / ${playersMax}`);
    if (playersList.length > 0) {
      lines.push(`Онлайн: ${playersList.join(", ")}`);
    }
    if (version) {
      lines.push(`Версия: ${version}`);
    }
  } else {
    lines.push("Сервер отключился");
  }

  lines.push(`Время (МСК): ${timeStr}`);
  return lines.join("\n");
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

  const prev = readPreviousState();
  const prevStatus = prev?.status || null;
  const startCheck = await checkTelegramStartCommand(prev?.lastUpdateId || 0);

  if (currentStatus === "UNKNOWN") {
    console.log("Status is UNKNOWN due to API error; skipping alert and preserving previous state.");
    writeState({
      status: prevStatus,
      checkedAt: prev?.checkedAt || Date.now(),
      lastUpdateId: startCheck.newLastUpdateId,
    });
    return;
  }

  const playersOnline = java.playersOnline + bedrock.playersOnline;
  const playersMax = Math.max(java.playersMax, bedrock.playersMax);
  const playersList = [...new Set([...java.playersList, ...bedrock.playersList])];
  const version = java.version || bedrock.version || null;
  const changed = !prevStatus || prevStatus !== currentStatus;

  console.log(
    `Previous: ${prevStatus || "NONE"} -> Current: ${currentStatus} (changed=${changed}, startCmd=${startCheck.requested})`
  );

  writeState({
    status: currentStatus,
    checkedAt: Date.now(),
    lastUpdateId: startCheck.newLastUpdateId,
  });

  if (!changed && !FORCE_TEST && !startCheck.requested) {
    console.log("No status change and no /start command; no notification sent.");
    return;
  }

  const hasTargets = Boolean((TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) || DISCORD_WEBHOOK_URL);
  if (!hasTargets) {
    console.log("No Telegram/Discord secrets configured yet. Skipping alert delivery.");
    return;
  }

  const message = buildStatusMessage({ currentStatus, playersOnline, playersMax, playersList, version });

  if (changed || FORCE_TEST) {
    await Promise.all([sendTelegram(message), sendDiscord(message)]);
  } else if (startCheck.requested) {
    await sendTelegram(message);
  }
}

main().catch(() => {
  console.error("Notifier script failed.");
  process.exit(1);
});
