# FollowUp Bot (Project_Discord)

Discord-бот для запису зустрічей, AI follow-up, задач у Trello і особистих нагадувань.

Після розмови в голосовому каналі бот:

1. записує учасників і робить STT з іменами;
2. генерує follow-up (підсумок / рішення / задачі);
3. витягує задачі з відповідальними та дедлайнами;
4. після підтвердження в Discord запускає агента з **function calling**, який сам створює картки в Trello і шле DM;
5. зберігає історію зустрічей і відповідає на питання по останній розмові;
6. щодня нагадує в особисті за день до дедлайну.

## Можливості

- **Авто-join** у voice, коли там ≥2 людей (не ботів), або вручну `/join`
- Запис голосу по спікерах → WAV + транскрипт
- Довгі репліки ріжуться на шматки під ліміт OpenAI STT (~25 МБ)
- AI follow-up українською + Discord embeds
- Нормалізація дедлайнів (`до п’ятниці`, `завтра`, `15 грудня` → конкретна дата)
- Кнопки **Підтвердити / Скасувати** перед діями агента
- Оркестратор з інструментами `create_trello_card` і `send_discord_message`
- DM з задачами + вкладений транскрипт
- `/ask`, `/history`, `/mytasks`, щоденні deadline-нагадування

## Команди

| Команда | Що робить |
| --- | --- |
| `/ping` | Перевірка, що бот онлайн |
| `/join` | Зайти в твій voice-канал і почати запис |
| `/stop` | Зупинити запис → STT → follow-up → задачі → підтвердження → Trello/DM |
| `/test` | Тестовий пайплайн з `followup_test.txt` (без голосу) |
| `/ask` | Питання по змісту останньої зустрічі (модалка) |
| `/history` | Останні 3 зустрічі з підсумками |
| `/mytasks` | Твої відкриті картки на дошці Trello (ephemeral) |
| `/check` | Список відкритих дошок Trello акаунта з токеном |

Якщо всі вийшли з voice під час запису, бот сам фіналізує сесію (як після `/stop`).

## Пайплайн після зустрічі

```
Voice /test
    → транскрипт + follow-up
    → агент задач (JSON локально, у Discord — лише embed)
    → кнопки Підтвердити / Скасувати
    → оркестратор (function calling)
         → create_trello_card
         → send_discord_message (DM + транскрипт)
```

## Вимоги

- [Node.js](https://nodejs.org/) 18+
- [FFmpeg](https://ffmpeg.org/) у `PATH` (для `@discordjs/voice`)
- Discord Application + Bot Token
- OpenAI API key (STT + чат-моделі)
- Trello API key + token + дошка

Перевірка FFmpeg:

```bash
ffmpeg -version
```

На Windows: `winget install Gyan.FFmpeg`, потім новий термінал.

## Налаштування Discord

1. [Discord Developer Portal](https://discord.com/developers/applications) → Bot → скопіюй токен.
2. Увімкни **Privileged Gateway Intents**:
   - **Server Members Intent** (матчинг учасників для DM / `/mytasks` / нагадувань)
3. Запроси бота на сервер зі скоупами `bot` + `applications.commands`.
4. Права на сервері:
   - View Channel, Send Messages
   - Connect, Speak
   - (бажано) Attach Files

## Налаштування Trello

1. [Trello Power-Up Admin / API](https://trello.com/power-ups/admin) → API key.
2. Згенеруй token з правами на читання/запис дощок.
3. Додай учасників на дошку — імена мають збігатися з Discord-ніками (username / display name), інакше картки створюються без assignee, а `/mytasks` / DM можуть не знайти людину.

## Встановлення

```bash
git clone https://github.com/PolkovnikPelmeshka/Project_Discord
cd Project_Discord
npm install
```

Створи `.env` у корені:

```env
DISCORD_TOKEN=...
OPENAI_API_KEY=...

TRELLO_API_KEY=...
TRELLO_TOKEN=...
TRELLO_BOARD_ID=...
# опційно:
# TRELLO_LIST_ID=
# TRELLO_LIST_NAME=

# моделі (опційно)
# OPENAI_SUMMARY_MODEL=gpt-4.1-mini
# OPENAI_TASKS_MODEL=gpt-4.1-mini

# авто-join / follow-up канал
# AUTO_JOIN_MIN_HUMANS=2
# AUTO_JOIN_TEXT_CHANNEL_ID=

# STT: макс. розмір WAV-шматка (байти), за замовчуванням ~20MB
# OPENAI_STT_MAX_BYTES=20971520

# нагадування про дедлайн
# DEADLINE_REMINDER_HOUR=9
# DEADLINE_REMINDER_DAYS_BEFORE=1
```

`.env`, `recordings/` і `data/` у git не потрапляють.

## Запуск

```bash
npm start
```

Після старту бот реєструє глобальні slash-команди (інколи з’являються із затримкою) і вмикає щоденні deadline-нагадування.

## Структура проєкту

```
index.js                      — Discord-клієнт, voice, команди, пайплайн
followup_test.txt             — тестова розмова для /test
agents/
  tasksAgent.js               — витяг задач зі змісту
  askAgent.js                 — відповіді /ask
  historyAgent.js             — огляд історії зустрічей
  followUpOrchestrator.js     — оркестратор з function calling
services/
  trelloTasks.js              — створення карток Trello
  trelloConfirm.js            — кнопки Підтвердити / Скасувати
  trelloMyTasks.js            — /mytasks
  agentTools.js               — інструменти create_trello_card / send_discord_message
  taskDmNotify.js             — матчинг Discord + DM
  deadlineResolve.js          — нормалізація дедлайнів
  deadlineReminders.js        — щоденні нагадування
  lastMeeting.js              — пошук збережених зустрічей
  discordEmbeds.js            — Discord embeds
recordings/                   — WAV, транскрипти, summary (локально)
data/                         — стан нагадувань (локально)
```

## Корисні нотатки

- JSON задач зберігається на диск у `recordings/`, у чат Discord не відправляється.
- Для `/test` підтвердити Trello може лише той, хто викликав команду; після голосової зустрічі — будь-хто в каналі.
- Нагадування про дедлайн шлеться раз на картку/користувача/дату (дедуп у `data/deadline-reminders.json`).

## Ліцензія

ISC
