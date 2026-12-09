# Discord Voice Bot

Бот для Discord на [discord.js](https://discord.js.org/) v14. Відповідає на slash-команди, заходить у голосовий канал автора `/join`, повідомляє учасників про початок запису і сам виходить, коли в каналі нікого не лишається.

## Команди

| Команда | Що робить |
| --- | --- |
| `/ping` | Перевіряє, що бот онлайн. Відповідь: `Pong!` |
| `/join` | Заходить у голосовий канал того, хто викликав команду. У чат каналу пише всім учасникам, що запис почався. |

Якщо після `/join` у каналі не лишається людей (інші боти не рахуються), бот автоматично виходить.

## Вимоги

- [Node.js](https://nodejs.org/) 18 або новіший
- [FFmpeg](https://ffmpeg.org/) у `PATH` (потрібен для голосових можливостей `@discordjs/voice`)
- додаток бота в [Discord Developer Portal](https://discord.com/developers/applications)

Перевірка FFmpeg:

```bash
ffmpeg -version
```

На Windows зручно встановити через winget: `winget install Gyan.FFmpeg`. Після встановлення відкрий новий термінал.

## Налаштування Discord

1. Створи Application → Bot і скопіюй токен.
2. Увімкни intent **Server Members Intent** не обов’язково. Потрібен gateway intent **Guild Voice States** (у коді вже вказаний, у порталі Privileged Intents для нього немає).
3. Запроси бота на сервер зі скоупами:
   - `bot`
   - `applications.commands`
4. На сервері дай боту права:
   - View Channel
   - Send Messages
   - Connect
   - Speak

## Встановлення

```bash
git clone <url-репозиторію>
cd Project_Discord
npm install
```

Створи файл `.env` у корені проєкту:

```env
DISCORD_TOKEN=твій_токен_бота
```

Файл `.env` у git не потрапляє (див. `.gitignore`). Не коміть токен і не публікуй його в README.

## Запуск

```bash
npm start
```

Після старту бот логіниться і реєструє глобальні slash-команди. `/join` може з’явитися в Discord не одразу (інколи кілька хвилин). Якщо команди немає — перезайди на сервер або зачекай.

## Структура

- `index.js` — клієнт, реєстрація команд, `/ping`, `/join`, автовихід з порожнього голосового каналу
- `.env` — токен бота (`DISCORD_TOKEN`)
- `package.json` — залежності та скрипт `start`

## Ліцензія

ISC
