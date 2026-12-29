/**
 * Публичная конфигурация интерфейса.
 * Не храните здесь пароли, токены или секреты!
 */
window.APP_CONFIG = Object.freeze({
  serverName: "ApexNodes Craft",
  serverTagline: "Мониторинг статуса сервера в реальном времени",
  serverHost: "2.msk.game.apexnodes.xyz",
  javaPort: 20010,
  bedrockPort: 20010,
  displayAddress: "2.msk.game.apexnodes.xyz:20010",
  // Оставьте пустым при запуске через Cloudflare Workers или локальный Node.js сервер.
  // Для публикации фронтенда на GitHub Pages с полной историей укажите URL вашего Worker, например:
  // apiBase: "https://minecraft-status-monitor.your-subdomain.workers.dev"
  // Если apiBase пустой и backend недоступен (чистый GitHub Pages), сайт автоматически
  // запрашивает реальный статус напрямую через публичный api.mcstatus.io.
  apiBase: "",
  refreshIntervalSec: 30,
  // Список никнеймов модераторов (без учёта регистра)
  moderators: ["fragmentov"],
});
