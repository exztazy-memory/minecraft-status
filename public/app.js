(() => {
  "use strict";

  const cfg = window.APP_CONFIG || {};
  const API_BASE = typeof cfg.apiBase === "string" ? cfg.apiBase.replace(/\/+$/, "") : "";
  const REFRESH_SEC = Math.max(15, Math.min(300, Number(cfg.refreshIntervalSec) || 30));

  const STATUS_CLASSES = {
    ONLINE: "status-online",
    OFFLINE: "status-offline",
    CHECKING: "status-checking",
    UNKNOWN: "status-unknown",
  };

  const RANGE_LABELS = {
    "24h": "24 часа",
    "7d": "7 дней",
    "30d": "30 дней",
  };

  const UUID_SAFE = /^[0-9a-f]{32}$/;
  const FALLBACK_AVATAR = "./logo.svg";

  const els = {
    serverName: document.getElementById("server-name"),
    serverTagline: document.getElementById("server-tagline"),
    serverAddress: document.getElementById("server-address"),
    copyBtn: document.getElementById("copy-ip-btn"),
    copyBtnText: document.getElementById("copy-btn-text"),
    notifyBtn: document.getElementById("notify-btn"),
    notifyBtnText: document.getElementById("notify-btn-text"),
    refreshBtn: document.getElementById("refresh-btn"),
    lastChecked: document.getElementById("last-checked"),
    countdown: document.getElementById("countdown"),
    staleBanner: document.getElementById("stale-banner"),
    staleBannerText: document.getElementById("stale-banner-text"),
    overallBadge: document.getElementById("overall-badge"),
    overallBadgeText: document.getElementById("overall-badge-text"),
    playersOnline: document.getElementById("players-online"),
    playersMax: document.getElementById("players-max"),
    playersProgress: document.getElementById("players-progress"),
    mcVersion: document.getElementById("mc-version"),
    serverPing: document.getElementById("server-ping"),
    serverPingUnit: document.getElementById("server-ping-unit"),
    serverTps: document.getElementById("server-tps"),
    serverTpsUnit: document.getElementById("server-tps-unit"),
    tpsHint: document.getElementById("tps-hint"),
    sessionDurationLabel: document.getElementById("session-duration-label"),
    sessionDuration: document.getElementById("session-duration"),
    sessionDurationHint: document.getElementById("session-duration-hint"),
    lastOfflineAt: document.getElementById("last-offline-at"),
    lastOfflineHint: document.getElementById("last-offline-hint"),
    playersSubtitle: document.getElementById("players-subtitle"),
    playersCountPill: document.getElementById("players-count-pill"),
    playersEmpty: document.getElementById("players-empty"),
    playersGroups: document.getElementById("players-groups"),
    toast: document.getElementById("toast"),
  };

  let currentRange = "24h";
  let secondsLeft = REFRESH_SEC;
  let lastManualRefreshAt = 0;
  let isFetching = false;
  let toastTimer = null;
  let currentCopyAddress = cfg.displayAddress || "2.msk.game.apexnodes.xyz:20010";
  const serverHost = String(cfg.serverHost || "2.msk.game.apexnodes.xyz");
  const javaPort = Number(cfg.javaPort) || 20010;
  const bedrockPort = Number(cfg.bedrockPort) || 20010;
  const moderatorSet = new Set(
    (Array.isArray(cfg.moderators) ? cfg.moderators : ["fragmentov"])
      .map((n) => String(n || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const isGitHubPages = /\.github\.io$/i.test(window.location.hostname);
  const TRACKER_KEY = `mc_status_tracker_${serverHost}_${javaPort}`;
  const NOTIFY_KEY = `mc_status_notify_${serverHost}_${javaPort}`;

  function isNotifySupported() {
    return typeof window !== "undefined" && "Notification" in window;
  }

  function loadNotifyEnabled() {
    try {
      return window.localStorage.getItem(NOTIFY_KEY) === "1";
    } catch {
      return false;
    }
  }

  function saveNotifyEnabled(enabled) {
    try {
      window.localStorage.setItem(NOTIFY_KEY, enabled ? "1" : "0");
    } catch {
      // Ignore storage errors
    }
  }

  let notifyEnabled = loadNotifyEnabled();

  function updateNotifyButton() {
    if (!els.notifyBtn || !els.notifyBtnText) return;
    if (!isNotifySupported()) {
      els.notifyBtn.classList.add("hidden");
      return;
    }
    const active = notifyEnabled && Notification.permission === "granted";
    els.notifyBtn.classList.toggle("btn-notify-active", active);
    els.notifyBtnText.textContent = active ? "Уведомления: вкл" : "Уведомления";
  }

  function sendBrowserNotification(title, body) {
    if (!notifyEnabled || !isNotifySupported() || Notification.permission !== "granted") return;
    try {
      new Notification(title, {
        body,
        icon: "./logo.svg",
        tag: `mc-status-${serverHost}-${javaPort}`,
        renotify: true,
      });
    } catch {
      // Some mobile browsers require ServiceWorker for new Notification()
    }
  }

  updateNotifyButton();

  function loadTracker() {
    try {
      const raw = window.localStorage.getItem(TRACKER_KEY);
      if (!raw) return { lastStatus: null, onlineSince: null, offlineSince: null, lastOfflineAt: null, trackingStartedAt: Date.now() };
      const parsed = JSON.parse(raw);
      const validStatus = (s) => (s === "ONLINE" || s === "OFFLINE" || s === "UNKNOWN" ? s : null);
      const validTs = (t) => (Number.isFinite(Number(t)) && Number(t) > 0 ? Number(t) : null);
      return {
        lastStatus: validStatus(parsed?.lastStatus),
        onlineSince: validTs(parsed?.onlineSince),
        offlineSince: validTs(parsed?.offlineSince),
        lastOfflineAt: validTs(parsed?.lastOfflineAt),
        trackingStartedAt: validTs(parsed?.trackingStartedAt) || Date.now(),
      };
    } catch {
      return { lastStatus: null, onlineSince: null, offlineSince: null, lastOfflineAt: null, trackingStartedAt: Date.now() };
    }
  }

  function saveTracker(t) {
    try {
      window.localStorage.setItem(TRACKER_KEY, JSON.stringify(t));
    } catch {
      // Ignore storage quota/privacy mode errors
    }
  }

  const tracker = loadTracker();

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (days > 0) return `${days}д ${hours}ч ${mins}м`;
    if (hours > 0) return `${hours}ч ${mins}м`;
    if (mins > 0) return `${mins}м ${secs}с`;
    return `${secs}с`;
  }

  function updateTrackerUI(now = Date.now()) {
    if (!els.sessionDuration || !els.lastOfflineAt) return;

    if (tracker.lastStatus === "ONLINE" && tracker.onlineSince) {
      els.sessionDurationLabel.textContent = "Сервер онлайн";
      els.sessionDuration.textContent = formatDuration(now - tracker.onlineSince);
      els.sessionDuration.style.color = "var(--online)";
      els.sessionDurationHint.textContent = `С ${formatDateTime(tracker.onlineSince)}`;
    } else if (tracker.lastStatus === "OFFLINE" && tracker.offlineSince) {
      els.sessionDurationLabel.textContent = "Сервер офлайн";
      els.sessionDuration.textContent = formatDuration(now - tracker.offlineSince);
      els.sessionDuration.style.color = "var(--offline)";
      els.sessionDurationHint.textContent = `Наблюдаем с ${formatDateTime(tracker.offlineSince)}`;
    } else {
      els.sessionDurationLabel.textContent = "Время работы";
      els.sessionDuration.textContent = "—";
      els.sessionDuration.style.color = "";
      els.sessionDurationHint.textContent = "Ожидание данных о статусе";
    }

    if (tracker.lastOfflineAt) {
      els.lastOfflineAt.textContent = formatDateTime(tracker.lastOfflineAt);
      els.lastOfflineHint.textContent =
        tracker.lastStatus === "OFFLINE"
          ? "Сервер сейчас отключён"
          : "Последний зафиксированный переход в OFFLINE";
    } else {
      els.lastOfflineAt.textContent = "—";
      els.lastOfflineHint.textContent = "Отключений пока не зафиксировано (отслеживается в браузере)";
    }
  }

  function recordStatusTransition(status, checkedAt) {
    const ts = Number.isFinite(Number(checkedAt)) ? Number(checkedAt) : Date.now();
    const prevStatus = tracker.lastStatus;

    if (status === "ONLINE") {
      if (prevStatus === "OFFLINE") {
        sendBrowserNotification(
          `${cfg.serverName || "Minecraft сервер"} — ONLINE`,
          `Сервер ${currentCopyAddress} снова работает!`
        );
      }
      if (prevStatus !== "ONLINE" || !tracker.onlineSince) {
        tracker.onlineSince = ts;
      }
      tracker.offlineSince = null;
      tracker.lastStatus = "ONLINE";
    } else if (status === "OFFLINE") {
      if (prevStatus === "ONLINE") {
        // Real transition from ONLINE -> OFFLINE
        tracker.lastOfflineAt = ts;
        tracker.offlineSince = ts;
        sendBrowserNotification(
          `${cfg.serverName || "Minecraft сервер"} — OFFLINE`,
          `Сервер ${currentCopyAddress} отключился (${formatDateTime(ts)}).`
        );
      } else if (!tracker.offlineSince) {
        tracker.offlineSince = ts;
        if (!tracker.lastOfflineAt) {
          tracker.lastOfflineAt = ts;
        }
      }
      tracker.onlineSince = null;
      tracker.lastStatus = "OFFLINE";
    }
    saveTracker(tracker);
    updateTrackerUI(Date.now());
  }

  // Initialize static config safely
  if (cfg.serverName) {
    els.serverName.textContent = cfg.serverName;
    document.title = `${cfg.serverName} — Мониторинг сервера`;
  }
  if (cfg.serverTagline) {
    els.serverTagline.textContent = cfg.serverTagline;
  }
  if (cfg.displayAddress) {
    els.serverAddress.textContent = cfg.displayAddress;
  }

  function formatTime(ms) {
    if (!Number.isFinite(Number(ms))) return "—";
    try {
      return new Intl.DateTimeFormat("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(new Date(Number(ms)));
    } catch {
      return "—";
    }
  }

  function formatDateTime(ms) {
    if (!Number.isFinite(Number(ms))) return "—";
    try {
      return new Intl.DateTimeFormat("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(Number(ms)));
    } catch {
      return "—";
    }
  }

  function setBadge(badgeEl, textEl, status) {
    const safeStatus = STATUS_CLASSES[status] ? status : "UNKNOWN";
    badgeEl.classList.remove("status-online", "status-offline", "status-checking", "status-unknown");
    badgeEl.classList.add(STATUS_CLASSES[safeStatus]);
    textEl.textContent = safeStatus;
  }

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.add("hidden");
    }, 2200);
  }

  function formatPercent(val) {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
    return `${Number(val).toFixed(1)}%`;
  }

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function renderStatus(data) {
    if (!data || typeof data !== "object") {
      setBadge(els.overallBadge, els.overallBadgeText, "UNKNOWN");
      els.staleBanner.classList.remove("hidden");
      els.staleBannerText.textContent = "API вернул некорректные данные. Статус неизвестен (UNKNOWN).";
      return;
    }

    if (data.server?.displayAddress) {
      currentCopyAddress = String(data.server.displayAddress);
      els.serverAddress.textContent = currentCopyAddress;
    }

    setBadge(els.overallBadge, els.overallBadgeText, data.overallStatus);

    // Stale / partial API warning
    if (data.stale) {
      els.staleBanner.classList.remove("hidden");
      els.staleBannerText.textContent =
        "Внешний API временно недоступен. Отображается последнее известное состояние (устаревшие данные).";
    } else if (data.allApiFailed) {
      els.staleBanner.classList.remove("hidden");
      els.staleBannerText.textContent =
        "Не удалось связаться с MCStatus API. Статус отмечен как UNKNOWN.";
    } else if (data.partialError) {
      els.staleBanner.classList.remove("hidden");
      els.staleBannerText.textContent =
        "Одна из редакций временно не отвечает на запрос API. Часть данных может быть устаревшей.";
    } else {
      els.staleBanner.classList.add("hidden");
    }

    // KPI cards
    const onlineCount = Number(data.players?.online) || 0;
    const maxCount = Number(data.players?.max) || 0;
    els.playersOnline.textContent = data.overallStatus === "ONLINE" ? String(onlineCount) : "0";
    els.playersMax.textContent = maxCount > 0 ? `/ ${maxCount}` : "/ —";
    const pct = maxCount > 0 ? Math.min(100, Math.round((onlineCount / maxCount) * 100)) : 0;
    els.playersProgress.style.width = data.overallStatus === "ONLINE" ? `${pct}%` : "0%";

    els.mcVersion.textContent = data.version || "—";

    if (Number.isFinite(Number(data.pingMs)) && data.overallStatus === "ONLINE") {
      els.serverPing.textContent = String(Math.round(Number(data.pingMs)));
      els.serverPingUnit.textContent = "мс";
    } else {
      els.serverPing.textContent = "—";
      els.serverPingUnit.textContent = "";
    }

    els.lastChecked.textContent = formatTime(data.checkedAt);

    // TPS (only shown if backend provides a real numeric value; never fabricated)
    const rawTps = data.tps;
    if (rawTps !== null && rawTps !== undefined && Number.isFinite(Number(rawTps)) && data.overallStatus === "ONLINE") {
      const tpsVal = Math.max(0, Math.min(20, Number(rawTps)));
      els.serverTps.textContent = tpsVal.toFixed(1);
      els.serverTpsUnit.textContent = "/ 20";
      els.serverTps.style.color =
        tpsVal >= 18 ? "var(--online)" : tpsVal >= 15 ? "var(--checking)" : "var(--offline)";
      els.tpsHint.textContent = "Текущий тикрейт сервера";
    } else {
      els.serverTps.textContent = "—";
      els.serverTpsUnit.textContent = "/ 20";
      els.serverTps.style.color = "";
      els.tpsHint.textContent =
        data.overallStatus === "ONLINE"
          ? "MCStatus API не передаёт TPS"
          : "Сервер сейчас офлайн";
    }

    // Record real status transition & update uptime/offline cards
    recordStatusTransition(data.overallStatus, data.checkedAt);

    // Players list
    renderPlayers(data);
  }

  function renderPlayers(data) {
    const players = Array.isArray(data.players?.list) ? data.players.list : [];
    const totalOnline = Number(data.players?.online) || 0;
    els.playersCountPill.textContent = data.overallStatus === "ONLINE" ? String(totalOnline) : "0";

    clearChildren(els.playersGroups);

    if (data.overallStatus !== "ONLINE") {
      els.playersSubtitle.textContent =
        data.overallStatus === "OFFLINE"
          ? "Сервер сейчас офлайн"
          : "Статус сервера неизвестен";
      els.playersEmpty.textContent = "Список игроков недоступен, пока сервер не онлайн.";
      els.playersEmpty.classList.remove("hidden");
      els.playersGroups.classList.add("hidden");
      return;
    }

    if (players.length === 0) {
      els.playersSubtitle.textContent =
        totalOnline > 0
          ? `Онлайн: ${totalOnline} (сервер не передаёт список никнеймов)`
          : "Сейчас на сервере никого нет";
      els.playersEmpty.textContent =
        totalOnline > 0
          ? `API вернул только количество игроков (${totalOnline}), без списка никнеймов.`
          : "Игроков онлайн пока нет.";
      els.playersEmpty.classList.remove("hidden");
      els.playersGroups.classList.add("hidden");
      return;
    }

    // Unified players list (deduplicated by name)
    const seenNames = new Set();
    const uniquePlayers = [];
    for (const p of players) {
      const key = String(p.name || "").toLowerCase();
      if (!key || seenNames.has(key)) continue;
      seenNames.add(key);
      uniquePlayers.push(p);
    }

    els.playersSubtitle.textContent = `Отображено: ${uniquePlayers.length} из ${totalOnline}`;
    els.playersEmpty.classList.add("hidden");
    els.playersGroups.classList.remove("hidden");

    const grid = document.createElement("div");
    grid.className = "players-grid";

    for (const player of uniquePlayers) {
      const isModerator = moderatorSet.has(player.name.toLowerCase());
      const card = document.createElement("div");
      card.className = isModerator ? "player-card is-moderator" : "player-card";

      const img = document.createElement("img");
      img.className = "player-avatar";
      img.width = 32;
      img.height = 32;
      img.alt = player.name;
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.src =
        player.uuid && UUID_SAFE.test(player.uuid)
          ? `https://mc-heads.net/avatar/${player.uuid}/40`
          : FALLBACK_AVATAR;
      img.addEventListener("error", () => {
        img.src = FALLBACK_AVATAR;
      }, { once: true });

      const info = document.createElement("div");
      info.className = "player-info";

      const name = document.createElement("span");
      name.className = "player-name";
      name.textContent = player.name;
      info.appendChild(name);

      if (isModerator) {
        const badge = document.createElement("span");
        badge.className = "player-role-badge";
        badge.textContent = "Модератор";
        info.appendChild(badge);
      }

      card.appendChild(img);
      card.appendChild(info);
      grid.appendChild(card);
    }

    els.playersGroups.appendChild(grid);
  }

  function renderUptimeStrip(history) {
    clearChildren(els.uptimeStrip);
    const totalSlots = 48;
    const padded = Array.isArray(history) ? history.slice(-totalSlots) : [];
    const emptySlots = Math.max(0, totalSlots - padded.length);

    for (let i = 0; i < emptySlots; i++) {
      const bar = document.createElement("div");
      bar.className = "uptime-bar";
      bar.title = "Нет данных";
      els.uptimeStrip.appendChild(bar);
    }

    for (const item of padded) {
      const bar = document.createElement("div");
      const cls =
        item.status === "ONLINE"
          ? "bar-online"
          : item.status === "OFFLINE"
            ? "bar-offline"
            : "bar-unknown";
      bar.className = `uptime-bar ${cls}`;
      bar.title = `${formatDateTime(item.checkedAt)} • ${item.status} • Игроки: ${item.playersOnline}`;
      els.uptimeStrip.appendChild(bar);
    }
  }

  function renderChart(points) {
    const svg = els.onlineChart;
    clearChildren(svg);
    els.chartTooltip.classList.add("hidden");

    if (!Array.isArray(points) || points.length < 2) {
      svg.classList.add("hidden");
      els.chartEmpty.classList.remove("hidden");
      return;
    }

    els.chartEmpty.classList.add("hidden");
    svg.classList.remove("hidden");

    const svgNS = "http://www.w3.org/2000/svg";
    const width = 800;
    const height = 220;
    const padX = 28;
    const padTop = 18;
    const padBottom = 26;
    const plotW = width - padX * 2;
    const plotH = height - padTop - padBottom;

    const maxPlayers = Math.max(
      1,
      ...points.map((p) => Number(p.playersOnline) || 0)
    );

    const defs = document.createElementNS(svgNS, "defs");
    const areaGrad = document.createElementNS(svgNS, "linearGradient");
    areaGrad.setAttribute("id", "chartAreaGrad");
    areaGrad.setAttribute("x1", "0");
    areaGrad.setAttribute("y1", "0");
    areaGrad.setAttribute("x2", "0");
    areaGrad.setAttribute("y2", "1");

    const stop1 = document.createElementNS(svgNS, "stop");
    stop1.setAttribute("offset", "0%");
    stop1.setAttribute("stop-color", "#A855F7");
    stop1.setAttribute("stop-opacity", "0.45");

    const stop2 = document.createElementNS(svgNS, "stop");
    stop2.setAttribute("offset", "100%");
    stop2.setAttribute("stop-color", "#38BDF8");
    stop2.setAttribute("stop-opacity", "0.02");

    areaGrad.appendChild(stop1);
    areaGrad.appendChild(stop2);

    const lineGrad = document.createElementNS(svgNS, "linearGradient");
    lineGrad.setAttribute("id", "chartLineGrad");
    lineGrad.setAttribute("x1", "0");
    lineGrad.setAttribute("y1", "0");
    lineGrad.setAttribute("x2", "1");
    lineGrad.setAttribute("y2", "0");

    const ls1 = document.createElementNS(svgNS, "stop");
    ls1.setAttribute("offset", "0%");
    ls1.setAttribute("stop-color", "#6366F1");
    const ls2 = document.createElementNS(svgNS, "stop");
    ls2.setAttribute("offset", "55%");
    ls2.setAttribute("stop-color", "#A855F7");
    const ls3 = document.createElementNS(svgNS, "stop");
    ls3.setAttribute("offset", "100%");
    ls3.setAttribute("stop-color", "#38BDF8");

    lineGrad.appendChild(ls1);
    lineGrad.appendChild(ls2);
    lineGrad.appendChild(ls3);

    defs.appendChild(areaGrad);
    defs.appendChild(lineGrad);
    svg.appendChild(defs);

    // Horizontal grid lines (deduplicated clean integer labels)
    const steps = maxPlayers <= 3 ? maxPlayers : 3;
    for (let i = 0; i <= steps; i++) {
      const y = padTop + (plotH / steps) * i;
      const line = document.createElementNS(svgNS, "line");
      line.setAttribute("x1", String(padX));
      line.setAttribute("x2", String(width - padX));
      line.setAttribute("y1", String(y));
      line.setAttribute("y2", String(y));
      line.setAttribute("stroke", "rgba(148,163,184,0.14)");
      line.setAttribute("stroke-dasharray", "4 4");
      svg.appendChild(line);

      const labelVal = Math.round(maxPlayers * (1 - i / steps));
      const label = document.createElementNS(svgNS, "text");
      label.setAttribute("x", "4");
      label.setAttribute("y", String(y + 4));
      label.setAttribute("fill", "#64748B");
      label.setAttribute("font-size", "11");
      label.textContent = String(labelVal);
      svg.appendChild(label);
    }

    const coords = points.map((p, idx) => {
      const x = padX + (plotW * idx) / Math.max(1, points.length - 1);
      const y = padTop + plotH - ((Number(p.playersOnline) || 0) / maxPlayers) * plotH;
      return { x, y, point: p };
    });

    const linePathD = coords
      .map((c, idx) => `${idx === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
      .join(" ");
    const areaPathD = `${linePathD} L ${coords[coords.length - 1].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

    const areaPath = document.createElementNS(svgNS, "path");
    areaPath.setAttribute("d", areaPathD);
    areaPath.setAttribute("fill", "url(#chartAreaGrad)");
    svg.appendChild(areaPath);

    const linePath = document.createElementNS(svgNS, "path");
    linePath.setAttribute("d", linePathD);
    linePath.setAttribute("fill", "none");
    linePath.setAttribute("stroke", "url(#chartLineGrad)");
    linePath.setAttribute("stroke-width", "3");
    linePath.setAttribute("stroke-linecap", "round");
    linePath.setAttribute("stroke-linejoin", "round");
    svg.appendChild(linePath);

    // Interactive hover dots
    for (const c of coords) {
      const hit = document.createElementNS(svgNS, "circle");
      hit.setAttribute("cx", c.x.toFixed(1));
      hit.setAttribute("cy", c.y.toFixed(1));
      hit.setAttribute("r", "10");
      hit.setAttribute("fill", "transparent");
      hit.style.cursor = "pointer";

      const dot = document.createElementNS(svgNS, "circle");
      dot.setAttribute("cx", c.x.toFixed(1));
      dot.setAttribute("cy", c.y.toFixed(1));
      dot.setAttribute("r", points.length <= 24 ? "3.5" : "2.2");
      dot.setAttribute("fill", c.point.status === "ONLINE" ? "#22C55E" : c.point.status === "OFFLINE" ? "#EF4444" : "#94A3B8");
      dot.setAttribute("stroke", "#0B0D14");
      dot.setAttribute("stroke-width", "1.5");

      hit.addEventListener("mouseenter", () => {
        dot.setAttribute("r", "5.5");
        els.chartTooltip.textContent =
          `${formatDateTime(c.point.checkedAt)} • ${c.point.status} • Игроки: ${c.point.playersOnline}`;
        els.chartTooltip.style.left = `${(c.x / width) * 100}%`;
        els.chartTooltip.style.top = `${(c.y / height) * 100}%`;
        els.chartTooltip.classList.remove("hidden");
      });

      hit.addEventListener("mouseleave", () => {
        dot.setAttribute("r", points.length <= 24 ? "3.5" : "2.2");
        els.chartTooltip.classList.add("hidden");
      });

      svg.appendChild(dot);
      svg.appendChild(hit);
    }

    // Start & end time labels
    const startLabel = document.createElementNS(svgNS, "text");
    startLabel.setAttribute("x", String(padX));
    startLabel.setAttribute("y", String(height - 6));
    startLabel.setAttribute("fill", "#64748B");
    startLabel.setAttribute("font-size", "11");
    startLabel.textContent = formatDateTime(points[0].checkedAt);
    svg.appendChild(startLabel);

    const endLabel = document.createElementNS(svgNS, "text");
    endLabel.setAttribute("x", String(width - padX));
    endLabel.setAttribute("y", String(height - 6));
    endLabel.setAttribute("text-anchor", "end");
    endLabel.setAttribute("fill", "#64748B");
    endLabel.setAttribute("font-size", "11");
    endLabel.textContent = formatDateTime(points[points.length - 1].checkedAt);
    svg.appendChild(endLabel);
  }

  function renderStats(stats) {
    if (!stats || typeof stats !== "object") return;
    els.chartRangeLabel.textContent = RANGE_LABELS[stats.range] || "24 часа";
    els.peakOnline.textContent =
      stats.peakOnline24h === null || stats.peakOnline24h === undefined
        ? "—"
        : String(stats.peakOnline24h);
    els.avgOnline.textContent =
      stats.avgOnline24h === null || stats.avgOnline24h === undefined
        ? "—"
        : String(stats.avgOnline24h);
    els.samplesCount.textContent = String(stats.samples24h || 0);

    renderChart(stats.chartPoints || []);
    renderUptimeStrip(stats.uptimeHistory || []);
  }

  async function safeFetchJson(path) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP_${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  async function fetchDirectMcStatus(edition, port) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const startedAt = Date.now();
    try {
      const url = `https://api.mcstatus.io/v2/status/${edition}/${encodeURIComponent(serverHost)}:${port}`;
      const res = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) return { status: "UNKNOWN", online: false, playersOnline: 0, playersMax: 0, playersList: [], version: null, pingMs: null };
      const data = await res.json();
      if (!data || typeof data.online !== "boolean") {
        return { status: "UNKNOWN", online: false, playersOnline: 0, playersMax: 0, playersList: [], version: null, pingMs: null };
      }
      const online = data.online === true;
      const list = online && Array.isArray(data.players?.list)
        ? data.players.list
            .filter((p) => p && typeof (p.name_clean || p.name_raw || p.name) === "string")
            .slice(0, 100)
            .map((p) => ({
              name: String(p.name_clean || p.name_raw || p.name).slice(0, 32),
              uuid: typeof p.uuid === "string" ? p.uuid.replace(/-/g, "").toLowerCase() : null,
              edition,
            }))
        : [];
      const pingMs = online
        ? (Number.isFinite(Number(data.round_trip_latency)) ? Math.round(Number(data.round_trip_latency)) : Math.max(0, Date.now() - startedAt))
        : null;
      return {
        status: online ? "ONLINE" : "OFFLINE",
        online,
        port,
        playersOnline: online ? Math.max(0, Number(data.players?.online) || 0) : 0,
        playersMax: online ? Math.max(0, Number(data.players?.max) || 0) : 0,
        playersList: list,
        version: online ? (data.version?.name_clean || data.version?.name_raw || null) : null,
        pingMs,
      };
    } catch {
      return { status: "UNKNOWN", online: false, port, playersOnline: 0, playersMax: 0, playersList: [], version: null, pingMs: null };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function refreshDirect() {
    const checkedAt = Date.now();
    const [java, bedrock] = await Promise.all([
      fetchDirectMcStatus("java", javaPort),
      fetchDirectMcStatus("bedrock", bedrockPort),
    ]);
    const overallStatus =
      java.status === "ONLINE" || bedrock.status === "ONLINE"
        ? "ONLINE"
        : java.status === "OFFLINE" && bedrock.status === "OFFLINE"
          ? "OFFLINE"
          : "UNKNOWN";
    const totalOnline = java.playersOnline + bedrock.playersOnline;
    const totalMax = Math.max(java.playersMax, bedrock.playersMax);
    const snapshot = {
      server: { host: serverHost, javaPort, bedrockPort, displayAddress: `${serverHost}:${javaPort}` },
      overallStatus,
      java,
      bedrock,
      players: { online: totalOnline, max: totalMax, list: [...java.playersList, ...bedrock.playersList] },
      version: java.version || bedrock.version || null,
      pingMs: java.pingMs ?? bedrock.pingMs ?? null,
      tps: null,
      checkedAt,
      stale: false,
      allApiFailed: java.status === "UNKNOWN" && bedrock.status === "UNKNOWN",
      partialError: (java.status === "UNKNOWN") !== (bedrock.status === "UNKNOWN"),
    };

    renderStatus(snapshot);
  }

  async function refreshAll() {
    if (isFetching) return;
    isFetching = true;
    els.refreshBtn.disabled = true;

    try {
      if (!API_BASE && isGitHubPages) {
        await refreshDirect();
        return;
      }
      const statusData = await safeFetchJson("/api/status");
      renderStatus(statusData);
    } catch {
      if (!API_BASE) {
        await refreshDirect();
      } else {
        setBadge(els.overallBadge, els.overallBadgeText, "UNKNOWN");
        els.staleBanner.classList.remove("hidden");
        els.staleBannerText.textContent =
          "Ошибка соединения с сервером мониторинга. Статус временно неизвестен (UNKNOWN).";
      }
    } finally {
      isFetching = false;
      els.refreshBtn.disabled = false;
      secondsLeft = REFRESH_SEC;
      els.countdown.textContent = `${secondsLeft}с`;
    }
  }

  // Copy IP handler
  els.copyBtn.addEventListener("click", async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(currentCopyAddress);
      } else {
        const tmp = document.createElement("textarea");
        tmp.value = currentCopyAddress;
        tmp.setAttribute("readonly", "");
        tmp.style.position = "absolute";
        tmp.style.left = "-9999px";
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand("copy");
        document.body.removeChild(tmp);
      }
      els.copyBtnText.textContent = "Скопировано";
      showToast("IP-адрес скопирован в буфер обмена!");
      setTimeout(() => {
        els.copyBtnText.textContent = "Копировать";
      }, 1800);
    } catch {
      showToast("Не удалось скопировать. Выделите адрес вручную.");
    }
  });

  // Browser notifications toggle
  if (els.notifyBtn) {
    els.notifyBtn.addEventListener("click", async () => {
      if (!isNotifySupported()) {
        showToast("Этот браузер не поддерживает уведомления.");
        return;
      }
      if (notifyEnabled && Notification.permission === "granted") {
        notifyEnabled = false;
        saveNotifyEnabled(false);
        updateNotifyButton();
        showToast("Уведомления в браузере отключены.");
        return;
      }
      if (Notification.permission === "denied") {
        showToast("Уведомления заблокированы в настройках браузера.");
        return;
      }
      try {
        const perm = await Notification.requestPermission();
        if (perm === "granted") {
          notifyEnabled = true;
          saveNotifyEnabled(true);
          updateNotifyButton();
          showToast("Уведомления включены! Работают, пока открыта вкладка.");
          sendBrowserNotification(
            "Уведомления включены",
            `Мы сообщим, когда ${cfg.serverName || currentCopyAddress} изменит статус.`
          );
        } else {
          notifyEnabled = false;
          saveNotifyEnabled(false);
          updateNotifyButton();
          showToast("Разрешение на уведомления не выдано.");
        }
      } catch {
        showToast("Не удалось включить уведомления.");
      }
    });
  }

  // Manual refresh (throttled to avoid spamming backend)
  els.refreshBtn.addEventListener("click", () => {
    const now = Date.now();
    if (now - lastManualRefreshAt < 4000) {
      showToast("Подождите пару секунд перед следующим обновлением.");
      return;
    }
    lastManualRefreshAt = now;
    refreshAll();
  });

  // Countdown loop (single timer, no parallel runaway loops)
  setInterval(() => {
    if (document.hidden) return;
    updateTrackerUI(Date.now());
    secondsLeft -= 1;
    if (secondsLeft <= 0) {
      secondsLeft = REFRESH_SEC;
      refreshAll();
    } else {
      els.countdown.textContent = `${secondsLeft}с`;
    }
  }, 1000);

  // Initial load
  refreshAll();
})();
