# Minecraft Server Status Monitor

Публичный сайт мониторинга Minecraft-сервера с поддержкой **Java Edition** и **Bedrock Edition**, реальной историей доступности и онлайна, кэшированием, защитой от перегрузки и строгими настройками безопасности.

## Архитектура

- **Frontend (`public/`)** — чистый HTML, CSS и Vanilla JS без тяжёлых фреймворков (совместим со строгим CSP, работает и на Cloudflare Workers Static Assets, и на GitHub Pages).
- **Backend (`worker/src/index.js`)** — Cloudflare Worker с:
  - Единым опросом сервера (single-flight lock) через [MCStatus API](https://mcstatus.io/docs)
  - Кэшированием на 30 секунд (в памяти + HTTP `Cache-Control`)
  - Хранением реальной истории в **Cloudflare D1** (SQLite) с параметризованными SQL-запросами
  - Cron Trigger (`* * * * *`) для непрерывного сбора статистики даже без посетителей
  - Ограничением частоты запросов (Rate Limiting) и строгими Security Headers / CSP
- **Локальный сервер (`local-server/server.mjs`)** — использует встроенные модули Node.js (`node:http`, `node:sqlite`) без сторонних npm-зависимостей.
- **Общее ядро (`shared/core.mjs`)** — валидация, очистка данных, опрос API, агрегация статистики, rate limiter и заголовки безопасности.

## Настройки портов

Редакции проверяются независимо. Если Bedrock использует отдельный порт, измените `BEDROCK_PORT`:

- В `wrangler.toml` (для Cloudflare Workers):
  ```toml
  [vars]
  SERVER_HOST = "2.msk.game.apexnodes.xyz"
  JAVA_PORT = "20010"
  BEDROCK_PORT = "19132" # укажите нужный порт Bedrock
  ```
- При локальном запуске через переменные окружения:
  ```powershell
  $env:BEDROCK_PORT = "19132"
  npm start
  ```

Временное название сервера и `apiBase` меняются в [public/config.js](public/config.js).

## Локальный запуск

Требуется Node.js `>= 22.5.0` (проверено на `v26.13.1`).

```powershell
cd C:\Users\Admin\.gemini\antigravity\scratch\minecraft-status
npm start
```

Откройте `http://127.0.0.1:8787`.

Запуск тестов:

```powershell
npm test
```

## Публикация (бесплатная инфраструктура)

### Вариант 1: Cloudflare Workers + D1 (рекомендуется)

1. Авторизуйтесь в Wrangler:
   ```powershell
   npx wrangler login
   ```
2. Создайте базу данных D1:
   ```powershell
   npx wrangler d1 create minecraft-status-db
   ```
3. Вставьте полученный `database_id` в `wrangler.toml`.
4. Примените схему базы данных:
   ```powershell
   npm run db:init:remote
   ```
5. Опубликуйте сайт и backend одной командой:
   ```powershell
   npm run worker:deploy
   ```

### Вариант 2: GitHub Pages (фронтенд) + Cloudflare Workers (backend)

1. Разверните backend по шагам 1–5 выше.
2. В `wrangler.toml` ограничьте `ALLOWED_ORIGIN` адресом вашего сайта на GitHub Pages, например:
   ```toml
   ALLOWED_ORIGIN = "https://USERNAME.github.io"
   ```
3. В `public/config.js` укажите URL Worker:
   ```js
   apiBase: "https://minecraft-status-monitor.YOUR-SUBDOMAIN.workers.dev"
   ```
4. Опубликуйте содержимое папки `public/` в GitHub Pages.

## Используемые сервисы

- [MCStatus API](https://mcstatus.io/docs) — проверка статуса Java и Bedrock
- [MC-Heads](https://mc-heads.net) — аватары игроков по UUID (только при наличии UUID)
- Cloudflare Workers + D1 + Cron Triggers — бесплатный backend и БД истории
- GitHub Pages (опционально) — бесплатный хостинг статики
