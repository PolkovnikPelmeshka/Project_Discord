/**
 * Discord-бот для запису голосових розмов.
 *
 * Загальний пайплайн:
 * 1) Авто-join — коли в voice ≥2 людей (не ботів), бот сам заходить і починає запис
 *    (або вручну /join)
 * 2) під час розмови аудіо зберігається в пам’яті окремими сегментами (по userId)
 * 3) /stop  — бот змішує сегменти в один WAV, робить STT з іменами (довгі репліки
 *            ріже на шматки під ліміт OpenAI), генерує підсумок ШІ в текстовий канал
 * 4) Агент задач (agents/tasksAgent.js) бере зміст і повертає JSON задач:
 *    заголовок, відповідальний, дедлайн, зміст
 * 5) Перед діями агента — кнопки «Підтвердити / Скасувати» в Discord
 * 6) Після підтвердження оркестратор (function calling) сам викликає
 *    create_trello_card / send_discord_message
 * 7) /test — бере followup_test.txt → follow-up → JSON → Trello → DM (без голосу)
 * 8) /ask  — питання по змісту останньої зустрічі (ШІ відповідає з follow-up/транскрипту)
 * 9) /history — список минулих зустрічей із підсумками
 * 10) /mytasks — відкриті картки викликача в Trello
 * 11) Щодня — DM-нагадування за день до дедлайну картки в Trello
 *
 * Секрети (DISCORD_TOKEN, OPENAI_API_KEY, TRELLO_API_KEY, TRELLO_TOKEN,
 * TRELLO_BOARD_ID / TRELLO_LIST_ID) читаються з файлу .env.
 */

// Підвантажує змінні з .env у process.env (токен бота, ключ OpenAI тощо).
require('dotenv').config();

// Робота з файловою системою: створення папок, збереження WAV/TXT.
const fs = require('fs');
// Зручна робота зі шляхами (Windows/Linux), щоб зібрати шлях до recordings/.
const path = require('path');

// Основна бібліотека Discord: клієнт, події, slash-команди, типи каналів.
const {
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
} = require('discord.js');
const {
  buildFollowUpEmbed,
  buildTasksEmbed,
  buildTrelloErrorEmbed,
  buildAskEmbed,
  buildHistoryEmbeds,
  buildMyTasksEmbed,
} = require('./services/discordEmbeds');
const { fetchMyOpenTrelloCards } = require('./services/trelloMyTasks');
const { startDeadlineReminderScheduler } = require('./services/deadlineReminders');

// Голосовий шар Discord:
// - joinVoiceChannel — підключитись до voice
// - entersState — дочекатись Ready
// - EndBehaviorType — коли закінчувати підписку на аудіо користувача (після тиші)
const {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
  getVoiceConnection,
  EndBehaviorType,
} = require('@discordjs/voice');

// prism-media: декодер Opus → PCM (сирі семпли звуку).
const prism = require('prism-media');
// OpenAI SDK: STT (gpt-transcribe) і чат-модель для підсумку зустрічі.
const OpenAI = require('openai');
// toFile перетворює Buffer у File-like об’єкт для API транскрипції без тимчасових файлів.
const { toFile } = require('openai');
// Агент задач: зміст розмови → JSON список задач.
const { runTasksAgent } = require('./agents/tasksAgent');
const { runAskAgent } = require('./agents/askAgent');
const { runHistoryAgent } = require('./agents/historyAgent');
const { confirmAndPushTasksToTrello } = require('./services/trelloConfirm');
const { findLatestMeeting } = require('./services/lastMeeting');

// --- Конфігурація з оточення та константи аудіо ---

// Токен Discord-бота. Без нього логін неможливий.
const token = process.env.DISCORD_TOKEN;
// Ключ OpenAI для STT і генерації підсумку.
const openaiApiKey = process.env.OPENAI_API_KEY;
// Trello API для /check (список дошок).
const trelloApiKey = process.env.TRELLO_API_KEY;
const trelloToken = process.env.TRELLO_TOKEN;
const trelloBoardId = process.env.TRELLO_BOARD_ID || '';
const trelloListId = process.env.TRELLO_LIST_ID || '';
const TRELLO_API_BASE = 'https://api.trello.com/1';
// Папка, куди зберігаємо WAV, транскрипти (.txt) і підсумки (.summary.txt).
const RECORDINGS_DIR = path.join(__dirname, 'recordings');
// Тестова розмова для /test.
const FOLLOWUP_TEST_FILE = path.join(__dirname, 'followup_test.txt');
// Автопідключення до voice, коли людей (не ботів) ≥ цього числа.
const AUTO_JOIN_MIN_HUMANS = Math.max(
  2,
  Number(process.env.AUTO_JOIN_MIN_HUMANS || 2) || 2,
);
// Куди слати follow-up після авто-join (опційно). Інакше — system / перший текст-канал.
const AUTO_JOIN_TEXT_CHANNEL_ID = process.env.AUTO_JOIN_TEXT_CHANNEL_ID || '';
// Guild-и, де зараз іде авто-join (анти-даблклік).
const autoJoiningGuilds = new Set();

// Параметри аудіо Discord voice (стандарт для @discordjs/voice):
// 48 kHz, стерео, 16-bit PCM little-endian.
const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 2; // 16 біт = 2 байти на один семпл одного каналу
// Розмір одного "кадру" семплів для обох каналів: L+R = 4 байти.
const FRAME_BYTES = CHANNELS * BYTES_PER_SAMPLE;
// Скільки байт PCM відповідає 1 мс звуку (потрібно для таймкодів і міксу).
const BYTES_PER_MS = (SAMPLE_RATE * FRAME_BYTES) / 1000;

// Ліміт Discord на довжину повідомлення ~2000 символів; беремо запас.
const DISCORD_MESSAGE_LIMIT = 1900;
// OpenAI audio transcription ≈ 25 МБ на файл; беремо запас під WAV-заголовок і multipart.
const OPENAI_STT_MAX_BYTES = Number(process.env.OPENAI_STT_MAX_BYTES || 20 * 1024 * 1024);
// При нарізці довгої репліки шукаємо тишу в цьому вікні від кінця шматка.
const STT_SPLIT_LOOKBACK_MS = 2_000;
// Занадто короткі сегменти (<250 мс) часто шум/клік — їх не транскрайбимо.
const MIN_SEGMENT_MS = 250;
// Якщо той самий користувач знову заговорив протягом 1.5 с — зливаємо в одну репліку.
const MERGE_GAP_MS = 1_500;
// Модель для підсумку (можна перевизначити в .env через OPENAI_SUMMARY_MODEL).
const SUMMARY_MODEL = process.env.OPENAI_SUMMARY_MODEL || 'gpt-4.1-mini';
// Модель агента задач (за замовчуванням та сама, що й для підсумку).
const TASKS_MODEL = process.env.OPENAI_TASKS_MODEL || SUMMARY_MODEL;

// Без токена бот не має сенсу запускатись.
if (!token) {
  console.error('DISCORD_TOKEN is missing in .env');
  process.exit(1);
}

// Клієнт OpenAI створюємо лише якщо є ключ.
// Якщо ключа немає — запис голосу все одно працюватиме, але STT/підсумок впадуть з помилкою.
const openai = openaiApiKey
  ? new OpenAI({ apiKey: openaiApiKey })
  : null;

// Гарантуємо існування папки recordings/ (recursive: true — не падає, якщо вже є).
fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

/**
 * Активні сесії запису по серверах.
 * Ключ: guildId (один сервер = максимум одна активна сесія).
 * Значення: об’єкт сесії (сегменти, receiver, textChannelId тощо).
 */
const recordingSessions = new Map();

/**
 * Опис slash-команд, які реєструються в Discord при старті.
 * toJSON() потрібен для REST API Discord.
 */
const commands = [
  // Проста перевірка, що бот живий і відповідає.
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Перевіряє, чи бот онлайн')
    .toJSON(),
  // Підключення до voice + старт запису.
  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Заходить у твій голосовий канал і починає запис')
    .toJSON(),
  // Стоп: зберегти аудіо → STT → підсумок у канал → вийти з voice.
  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Зупиняє запис, робить STT, надсилає підсумок у канал і виходить')
    .toJSON(),
  // Список відкритих дошок Trello.
  new SlashCommandBuilder()
    .setName('check')
    .setDescription('Показує всі твої дошки в Trello')
    .toJSON(),
  // Тест без голосу: followup_test.txt → follow-up → JSON → Trello.
  new SlashCommandBuilder()
    .setName('test')
    .setDescription('Тест: followup_test.txt → follow-up → JSON → Trello')
    .toJSON(),
  // Питання по останній зустрічі (без опцій — питання в модалці).
  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Питання по змісту останньої зустрічі')
    .toJSON(),
  // Історія збережених зустрічей.
  new SlashCommandBuilder()
    .setName('history')
    .setDescription('Список минулих зустрічей з підсумками')
    .toJSON(),
  // Відкриті картки викликача в Trello.
  new SlashCommandBuilder()
    .setName('mytasks')
    .setDescription('Показує твої відкриті картки в Trello')
    .toJSON(),
];

/**
 * Discord-клієнт.
 * Intents:
 * - Guilds: сервери, канали, slash-команди
 * - GuildVoiceStates: відстеження хто зайшов/вийшов з voice (для auto-leave)
 */
const client = new Client({
  // GuildMembers потрібен, щоб знаходити учасників за ніком для особистих DM.
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
  ],
});

/**
 * Подія готовності бота (один раз після логіну).
 * Тут реєструємо глобальні slash-команди через REST.
 * Увага: глобальна реєстрація може поширюватись у Discord із затримкою (інколи до кількох хвилин).
 */
client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);

  // REST-клієнт Discord API v10 з токеном бота.
  const rest = new REST({ version: '10' }).setToken(token);
  // put(...) повністю перезаписує список application commands для цього бота.
  await rest.put(Routes.applicationCommands(readyClient.user.id), {
    body: commands,
  });

  console.log('Slash commands registered');

  // Щоденні DM за день до дедлайну Trello.
  startDeadlineReminderScheduler({
    client: readyClient,
    trelloConfig: {
      apiKey: trelloApiKey,
      token: trelloToken,
      apiBase: TRELLO_API_BASE,
      boardId: trelloBoardId,
      listId: trelloListId,
    },
    statePath: path.join(__dirname, 'data', 'deadline-reminders.json'),
  });
});

/**
 * Реакція на зміну голосового стану учасників.
 * - авто-join, коли в каналі ≥ AUTO_JOIN_MIN_HUMANS людей;
 * - auto-leave + збереження запису, коли канал бота порожній.
 */
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  // Ігноруємо власні mute/deaf/join бота.
  if (newState.id === client.user?.id || oldState.id === client.user?.id) {
    return;
  }

  const guild = oldState.guild ?? newState.guild;

  // Авто-join: хтось зайшов / перейшов у voice з достатньою кількістю людей.
  const joinedOrMoved =
    newState.channelId &&
    newState.channelId !== oldState.channelId &&
    newState.channel?.type === ChannelType.GuildVoice;

  if (joinedOrMoved) {
    void maybeAutoJoinVoice(newState.channel);
  }

  // Auto-leave лише для каналу, де зараз сидить бот.
  const connection = getVoiceConnection(guild.id);
  if (!connection) return;

  const botChannelId = connection.joinConfig.channelId;
  const leftBotChannel =
    oldState.channelId === botChannelId && newState.channelId !== botChannelId;
  const joinedBotChannel =
    newState.channelId === botChannelId && oldState.channelId !== botChannelId;

  if (!leftBotChannel && !joinedBotChannel) return;

  const channel = guild.channels.cache.get(botChannelId);
  if (!channel) {
    void finalizeRecording(guild.id, { destroyConnection: true });
    return;
  }

  void leaveIfEmpty(channel);
});

/**
 * Обробник взаємодій: slash-команди + модалка /ask.
 */
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isModalSubmit() && interaction.customId === 'ask-modal') {
      await handleAskModal(interaction);
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    // /ping — миттєва відповідь для health-check.
    if (interaction.commandName === 'ping') {
      await interaction.reply('Pong!');
      return;
    }

    // /join — старт запису.
    if (interaction.commandName === 'join') {
      await handleJoin(interaction);
      return;
    }

    // /stop — кінець запису + STT + підсумок.
    if (interaction.commandName === 'stop') {
      await handleStop(interaction);
      return;
    }

    // /check — усі відкриті дошки Trello.
    if (interaction.commandName === 'check') {
      await handleCheck(interaction);
      return;
    }

    // /test — followup_test.txt → follow-up → JSON → Trello.
    if (interaction.commandName === 'test') {
      await handleTest(interaction);
      return;
    }

    // /ask — відкриває модалку з питанням (без параметрів slash).
    if (interaction.commandName === 'ask') {
      await handleAsk(interaction);
      return;
    }

    // /history — список минулих зустрічей з підсумками.
    if (interaction.commandName === 'history') {
      await handleHistory(interaction);
      return;
    }

    // /mytasks — відкриті картки викликача в Trello.
    if (interaction.commandName === 'mytasks') {
      await handleMyTasks(interaction);
    }
  } catch (error) {
    // Будь-яка неперехоплена помилка в хендлері команди.
    console.error(error);
    const message = 'Не вдалося виконати команду.';
    // Якщо вже відповіли/зробили defer — треба followUp, інакше звичайний reply.
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({
        content: message,
        flags: MessageFlags.Ephemeral,
      });
    } else if (interaction.isRepliable?.()) {
      await interaction.reply({
        content: message,
        flags: MessageFlags.Ephemeral,
      });
    }
  }
});

/**
 * /test — без голосу:
 * 1) читає followup_test.txt
 * 2) робить follow-up зміст
 * 3) агент задач → JSON
 * 4) створює картки в Trello
 */
async function handleTest(interaction) {
  await interaction.deferReply();

  if (!fs.existsSync(FOLLOWUP_TEST_FILE)) {
    await interaction.editReply(
      `Не знайдено файл \`${path.basename(FOLLOWUP_TEST_FILE)}\` у корені проєкту.`,
    );
    return;
  }

  const conversationText = fs.readFileSync(FOLLOWUP_TEST_FILE, 'utf8').trim();
  if (!conversationText) {
    await interaction.editReply('`followup_test.txt` порожній.');
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outBase = path.join(RECORDINGS_DIR, `test-followup-${stamp}`);
  const files = [];

  try {
    await interaction.editReply('Читаю `followup_test.txt` і роблю follow-up...');

    const transcriptPath = `${outBase}.transcript.txt`;
    fs.writeFileSync(transcriptPath, conversationText, 'utf8');
    files.push(transcriptPath);

    const summary = await summarizeMeeting(conversationText);
    const summaryPath = `${outBase}.summary.txt`;
    fs.writeFileSync(summaryPath, summary, 'utf8');
    files.push(summaryPath);

    await sendEmbedMessage(
      interaction.channel,
      buildFollowUpEmbed(summary, {
        title: '📋 Follow-up (тест)',
        footer: 'джерело: followup_test.txt',
      }),
    );

    await interaction.editReply('Follow-up готовий. Витягую задачі в JSON...');

    const tasksPayload = await runTasksAgent(summary, {
      openai,
      model: TASKS_MODEL,
    });
    const tasksJson = JSON.stringify(tasksPayload, null, 2);
    const tasksPath = `${outBase}.tasks.json`;
    fs.writeFileSync(tasksPath, tasksJson, 'utf8');
    // JSON лишаємо на диску, у Discord не відправляємо.

    await sendEmbedMessage(
      interaction.channel,
      buildTasksEmbed(tasksPayload.tasks),
    );

    if (!tasksPayload.tasks.length) {
      await interaction.editReply({
        content: 'Follow-up і JSON готові, але задач не знайдено — у Trello нічого не створювалось.',
        files,
      });
      return;
    }

    if (!trelloApiKey || !trelloToken) {
      await interaction.editReply({
        content:
          'Follow-up і JSON готові, але Trello не налаштовано (`TRELLO_API_KEY` / `TRELLO_TOKEN`).',
        files,
      });
      return;
    }

    await interaction.editReply(
      'Задачі готові. Підтверди створення карток у Trello кнопками нижче...',
    );

    const pushResult = await confirmAndPushTasksToTrello({
      channel: interaction.channel,
      tasks: tasksPayload.tasks,
      guild: interaction.guild,
      transcriptPath,
      requesterId: interaction.user.id,
      includeTasksEmbed: false,
      openai,
      model: TASKS_MODEL,
      summary,
      trelloConfig: {
        apiKey: trelloApiKey,
        token: trelloToken,
        apiBase: TRELLO_API_BASE,
        boardId: trelloBoardId,
        listId: trelloListId,
      },
    });

    if (pushResult.trelloResult) {
      const trelloPath = `${outBase}.trello.json`;
      fs.writeFileSync(trelloPath, JSON.stringify(pushResult.trelloResult, null, 2), 'utf8');
      files.push(trelloPath);
    }

    const statusLine =
      pushResult.status === 'confirmed'
        ? `Trello: створено ${pushResult.trelloResult?.created?.length || 0} карток` +
          (pushResult.dmResult?.sent?.length
            ? `, DM: ${pushResult.dmResult.sent.length}`
            : '')
        : pushResult.status === 'cancelled'
          ? 'Trello: скасовано'
          : pushResult.status === 'timeout'
            ? 'Trello: час підтвердження вийшов'
            : `Trello: ${pushResult.error || 'помилка'}`;

    await interaction.editReply({
      content: `Тест завершено: \`followup_test.txt\` → follow-up → JSON → ${statusLine}.`,
      files,
    });
  } catch (error) {
    console.error('/test failed:', error);
    await interaction.editReply(
      `Тест не вдався: ${error.message || 'невідома помилка'}`,
    );
  }
}

/**
 * /history — агент історії: список минулих зустрічей з підсумками.
 */
async function handleHistory(interaction) {
  await interaction.deferReply();

  try {
    const { meetings, overview } = await runHistoryAgent(RECORDINGS_DIR, {
      openai,
      model: TASKS_MODEL,
      guildId: interaction.guildId || null,
      limit: 3,
    });

    if (!meetings.length) {
      await interaction.editReply({
        embeds: buildHistoryEmbeds([]),
      });
      return;
    }

    const embeds = buildHistoryEmbeds(meetings, { limitShown: meetings.length });
    if (overview) {
      embeds[0].setDescription(
        [
          embeds[0].data.description || '',
          '',
          '**Огляд агента:**',
          overview.length > 900 ? `${overview.slice(0, 899)}…` : overview,
        ]
          .filter(Boolean)
          .join('\n')
          .slice(0, 4096),
      );
    }

    // Discord: максимум 10 embed на повідомлення.
    await interaction.editReply({ embeds: embeds.slice(0, 10) });
  } catch (error) {
    console.error('/history failed:', error);
    await interaction.editReply(
      `Не вдалося отримати історію: ${error.message || 'невідома помилка'}`,
    );
  }
}

/**
 * /ask — відкриває модалку (без параметра в slash-команді).
 */
async function handleAsk(interaction) {
  if (!openai) {
    await interaction.reply({
      content: 'OPENAI_API_KEY не налаштовано — /ask недоступний.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const modal = new ModalBuilder()
    .setCustomId('ask-modal')
    .setTitle('Питання по зустрічі');

  const questionInput = new TextInputBuilder()
    .setCustomId('ask-question')
    .setLabel('Наприклад: що вирішили про дизайн?')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMinLength(3)
    .setMaxLength(500);

  modal.addComponents(new ActionRowBuilder().addComponents(questionInput));
  await interaction.showModal(modal);
}

/**
 * Відповідь після submit модалки /ask.
 */
async function handleAskModal(interaction) {
  const question = interaction.fields.getTextInputValue('ask-question').trim();
  if (!question) {
    await interaction.reply({
      content: 'Напиши питання, наприклад: «що вирішили про дизайн?»',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (!openai) {
    await interaction.reply({
      content: 'OPENAI_API_KEY не налаштовано — /ask недоступний.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply();

  const meeting = findLatestMeeting(RECORDINGS_DIR, {
    guildId: interaction.guildId || null,
  });

  if (!meeting) {
    await interaction.editReply(
      'Ще немає збереженої зустрічі. Зроби запис (/join → /stop), авто-join або /test.',
    );
    return;
  }

  try {
    const answer = await runAskAgent(question, meeting, {
      openai,
      model: TASKS_MODEL,
    });

    await interaction.editReply({
      embeds: [
        buildAskEmbed({
          question,
          answer,
          meetingId: meeting.id,
          hasSummary: Boolean(meeting.summary),
          hasTranscript: Boolean(meeting.transcript),
        }),
      ],
    });
  } catch (error) {
    console.error('/ask failed:', error);
    await interaction.editReply(
      `Не вдалося відповісти: ${error.message || 'невідома помилка'}`,
    );
  }
}

/**
 * /mytasks — відкриті картки Trello для того, хто викликав команду.
 */
async function handleMyTasks(interaction) {
  if (!trelloApiKey || !trelloToken) {
    await interaction.reply({
      content:
        'Trello не налаштовано. Додай `TRELLO_API_KEY` і `TRELLO_TOKEN` у `.env`, потім перезапусти бота.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const result = await fetchMyOpenTrelloCards({
      apiKey: trelloApiKey,
      token: trelloToken,
      apiBase: TRELLO_API_BASE,
      boardId: trelloBoardId,
      listId: trelloListId,
      discordUser: interaction.user,
      guildMember: interaction.member,
    });

    const displayName =
      interaction.member?.displayName ||
      interaction.user.globalName ||
      interaction.user.username;

    await interaction.editReply({
      embeds: [buildMyTasksEmbed(result, { displayName })],
    });
  } catch (error) {
    console.error('/mytasks failed:', error);
    await interaction.editReply(
      `Не вдалося отримати задачі з Trello: ${error.message || 'невідома помилка'}`,
    );
  }
}

/**
 * /check — список відкритих дошок Trello (лише тому, хто викликав).
 */
async function handleCheck(interaction) {
  if (!trelloApiKey || !trelloToken) {
    await interaction.reply({
      content:
        'Trello не налаштовано. Додай `TRELLO_API_KEY` і `TRELLO_TOKEN` у `.env`, потім перезапусти бота.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const boards = await fetchTrelloBoards();

    if (!boards.length) {
      await interaction.editReply('У цьому акаунті Trello немає відкритих дошок.');
      return;
    }

    const lines = boards.map((board, index) => {
      const url = board.shortUrl || board.url;
      return `${index + 1}. **${board.name}** — ${url}`;
    });

    const full = `Твої дошки в Trello (${boards.length}):\n${lines.join('\n')}`;
    const chunks = splitDiscordMessage(full, DISCORD_MESSAGE_LIMIT);

    await interaction.editReply(chunks[0]);
    for (let i = 1; i < chunks.length; i++) {
      await interaction.followUp({
        content: chunks[i],
        flags: MessageFlags.Ephemeral,
      });
    }
  } catch (error) {
    console.error('Trello /check failed:', error);
    await interaction.editReply(
      `Не вдалося отримати дошки Trello: ${error.message || 'невідома помилка'}`,
    );
  }
}

/**
 * GET /members/me/boards — відкриті дошки поточного користувача Trello.
 */
async function fetchTrelloBoards() {
  const params = new URLSearchParams({
    key: trelloApiKey,
    token: trelloToken,
    filter: 'open',
    fields: 'name,url,shortUrl,closed',
  });

  const response = await fetch(
    `${TRELLO_API_BASE}/members/me/boards?${params.toString()}`,
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Trello API ${response.status}: ${body.slice(0, 200)}`);
  }

  const boards = await response.json();
  return boards
    .filter((board) => !board.closed)
    .sort((a, b) => a.name.localeCompare(b.name, 'uk'));
}

/**
 * /join — підключити бота до голосового каналу автора команди і почати запис.
 *
 * Важливі перевірки:
 * - команда лише на сервері (не в DM)
 * - автор уже в voice
 * - у бота є права Connect/Speak/View/Send
 * - на сервері ще немає активної сесії запису
 */
async function handleJoin(interaction) {
  // Slash-команди voice не мають сенсу в особистих повідомленнях.
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: 'Цю команду можна використати лише на сервері.',
      ephemeral: true,
    });
    return;
  }

  const member = interaction.member;
  // Поточний голосовий канал користувача (або undefined, якщо не в voice).
  const voiceChannel = member.voice?.channel;

  // Підтримуємо звичайні voice-канали (не stage/thread тощо).
  if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) {
    await interaction.reply({
      content: 'Спочатку зайди в голосовий канал, а потім використай /join.',
      ephemeral: true,
    });
    return;
  }

  // Перевірка прав бота саме в цьому каналі.
  const me = interaction.guild.members.me;
  const permissions = voiceChannel.permissionsFor(me);
  if (!permissions?.has(['Connect', 'Speak', 'ViewChannel', 'SendMessages'])) {
    await interaction.reply({
      content:
        'Бот не має прав зайти в цей канал або написати там повідомлення (Connect, Speak, View Channel, Send Messages).',
      ephemeral: true,
    });
    return;
  }

  // Одна активна сесія на guild — щоб не плутати сегменти/файли.
  if (recordingSessions.has(interaction.guild.id) || autoJoiningGuilds.has(interaction.guild.id)) {
    await interaction.reply({
      content: 'Запис уже йде. Спочатку зупини його командою /stop.',
      ephemeral: true,
    });
    return;
  }

  // deferReply дає час на підключення до voice (Discord вимагає відповідь <3 с,
  // а join може зайняти довше). Після цього відповідаємо через editReply.
  await interaction.deferReply();

  await joinAndStartRecording(voiceChannel, {
    textChannelId: interaction.channelId,
    announceReason: 'manual',
  });

  await interaction.editReply(
    `Зайшов у ${voiceChannel} і почав запис. Зупинити: /stop`,
  );
}

/**
 * Автопідключення: якщо в voice-каналі ≥ AUTO_JOIN_MIN_HUMANS людей
 * і бот ще не записує на цьому сервері — заходимо й стартуємо запис.
 */
async function maybeAutoJoinVoice(voiceChannel) {
  if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) return;

  const guild = voiceChannel.guild;
  if (!guild) return;

  // AFK-канал не записуємо.
  if (guild.afkChannelId && voiceChannel.id === guild.afkChannelId) return;

  const humans = nonBotMembers(voiceChannel).size;
  if (humans < AUTO_JOIN_MIN_HUMANS) return;

  // Уже в цьому каналі / уже пишемо / уже заходимо.
  const connection = getVoiceConnection(guild.id);
  if (connection?.joinConfig?.channelId === voiceChannel.id) return;
  if (recordingSessions.has(guild.id) || autoJoiningGuilds.has(guild.id)) return;

  const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
  if (!me) return;

  const permissions = voiceChannel.permissionsFor(me);
  if (!permissions?.has(['Connect', 'Speak', 'ViewChannel', 'SendMessages'])) {
    console.warn(
      `Auto-join skipped for #${voiceChannel.name}: missing Connect/Speak/View/Send`,
    );
    return;
  }

  autoJoiningGuilds.add(guild.id);
  try {
    // Ще раз перевіряємо після lock (race між двома voice updates).
    if (recordingSessions.has(guild.id)) return;
    if (nonBotMembers(voiceChannel).size < AUTO_JOIN_MIN_HUMANS) return;

    const textChannelId = await resolveFollowUpTextChannelId(guild);
    console.log(
      `Auto-join: ${guild.name} / #${voiceChannel.name} (${nonBotMembers(voiceChannel).size} people)`,
    );

    await joinAndStartRecording(voiceChannel, {
      textChannelId,
      announceReason: 'auto',
    });
  } catch (error) {
    console.error('Auto-join failed:', error);
    const existing = getVoiceConnection(guild.id);
    if (existing && !recordingSessions.has(guild.id)) {
      existing.destroy();
    }
  } finally {
    autoJoiningGuilds.delete(guild.id);
  }
}

/**
 * Спільна логіка join для /join і автопідключення.
 * selfDeaf: false — інакше Discord не віддає чуже аудіо.
 * selfMute: true — бот лише слухає.
 */
async function joinAndStartRecording(
  voiceChannel,
  { textChannelId, announceReason = 'manual' } = {},
) {
  const guild = voiceChannel.guild;

  const existing = getVoiceConnection(guild.id);
  if (existing) existing.destroy();

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: true,
  });

  await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

  startRecording(connection, guild.id, voiceChannel.id, {
    textChannelId: textChannelId || null,
  });

  const participants = nonBotMembers(voiceChannel);
  const mentions = participants.map((m) => `<@${m.id}>`).join(' ');
  const suffix =
    announceReason === 'auto'
      ? 'Запис почався автоматично (≥2 учасники). Зупинити: /stop'
      : 'Запис почався. Зупинити: /stop';
  const recordingNotice = mentions ? `${mentions}\n${suffix}` : suffix;
  await voiceChannel.send(recordingNotice).catch((error) => {
    console.warn('Could not announce recording in voice channel:', error.message);
  });

  await leaveIfEmpty(voiceChannel);
}

/**
 * Текстовий канал для follow-up після авто-join.
 * Пріоритет: AUTO_JOIN_TEXT_CHANNEL_ID → system channel → перший доступний text.
 */
async function resolveFollowUpTextChannelId(guild) {
  if (AUTO_JOIN_TEXT_CHANNEL_ID) {
    const configured = await guild.channels
      .fetch(AUTO_JOIN_TEXT_CHANNEL_ID)
      .catch(() => null);
    if (configured?.isTextBased?.()) return configured.id;
  }

  if (guild.systemChannelId) {
    const system = await guild.channels.fetch(guild.systemChannelId).catch(() => null);
    if (system?.isTextBased?.()) return system.id;
  }

  const me = guild.members.me;
  const textChannel = guild.channels.cache.find((channel) => {
    if (!channel.isTextBased?.() || channel.isThread?.()) return false;
    if (!me) return true;
    return channel.permissionsFor(me)?.has(['ViewChannel', 'SendMessages']);
  });

  return textChannel?.id || null;
}

/**
 * /stop — зупинити запис, зберегти WAV, зробити STT з іменами,
 * згенерувати підсумок ШІ і надіслати його в текстовий канал.
 */
async function handleStop(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: 'Цю команду можна використати лише на сервері.',
      ephemeral: true,
    });
    return;
  }

  const session = recordingSessions.get(interaction.guild.id);
  const connection = getVoiceConnection(interaction.guild.id);

  // Немає ні сесії, ні voice-з’єднання — зупиняти нічого.
  if (!session && !connection) {
    await interaction.reply({
      content: 'Бот зараз не в голосовому каналі і нічого не записує.',
      ephemeral: true,
    });
    return;
  }

  // STT + LLM можуть зайняти десятки секунд — обов’язково defer.
  await interaction.deferReply();

  // Закриваємо сесію, міксуємо WAV, рвемо voice.
  const result = await finalizeRecording(interaction.guild.id, {
    destroyConnection: true,
  });

  // Якщо ніхто не говорив — сегментів немає, файл не створено.
  if (!result?.filePath) {
    await interaction.editReply('Запис зупинено. Аудіо не збережено (ніхто не говорив).');
    return;
  }

  // Проміжний статус, щоб користувач бачив прогрес у Discord.
  await interaction.editReply('Запис збережено. Розпізнаю мову по спікерах (STT)...');

  // Повний пайплайн: транскрипт → підсумок → пост у канал + файли для вкладення.
  const processed = await processTranscriptAndSummary({
    filePath: result.filePath,
    segments: result.segments,
    guild: interaction.guild,
    textChannel: interaction.channel,
  });

  // Фінальна відповідь на slash-команду (з вкладеннями WAV/TXT за можливості).
  const reply = {
    content: buildStopReply({
      audioPath: result.filePath,
      transcript: processed.transcript,
      transcriptPath: processed.transcriptPath,
      sttError: processed.sttError,
      summaryError: processed.summaryError,
      summaryPosted: processed.summaryPosted,
      tasksError: processed.tasksError,
      tasksPosted: processed.tasksPosted,
      trelloError: processed.trelloError,
      trelloUploaded: processed.trelloUploaded,
      dmNotified: processed.dmNotified,
      dmError: processed.dmError,
      audioAttached: processed.files.includes(result.filePath),
    }),
  };

  if (processed.files.length) reply.files = processed.files;
  await interaction.editReply(reply);
}

/**
 * Створює й реєструє сесію запису для guild.
 *
 * @param {VoiceConnection} connection — активне voice-з’єднання
 * @param {string} guildId
 * @param {string} channelId — id голосового каналу
 * @param {{ textChannelId?: string }} options — куди потім слати підсумок
 */
function startRecording(connection, guildId, channelId, { textChannelId } = {}) {
  const session = {
    guildId,
    channelId,
    // Текстовий канал для підсумку (звідки був /join). Може бути null.
    textChannelId: textChannelId || null,
    // Момент старту сесії — нульова точка для таймкодів [mm:ss].
    startedAt: Date.now(),
    // Масив реплік: { userId, offsetMs, pcm Buffer }.
    segments: [],
    // Хто зараз активно пишеться (щоб не відкривати другий stream на того ж user).
    activeUsers: new Set(),
    // Збережена функція-слухач, щоб потім зняти її через .off(...).
    speakingHandler: null,
    // Receiver дає окремі Opus-потоки по кожному userId (це і є "безкоштовна діаризація").
    receiver: connection.receiver,
  };

  /**
   * Discord емітить 'start', коли користувач починає говорити (VAD на їхньому боці).
   * На кожен старт відкриваємо підписку на його аудіо до паузи/тиші.
   */
  const onSpeakingStart = (userId) => {
    // Якщо вже пишемо цього user — не створюємо паралельний stream.
    if (session.activeUsers.has(userId)) return;
    recordUserSegment(session, userId);
  };

  session.speakingHandler = onSpeakingStart;
  connection.receiver.speaking.on('start', onSpeakingStart);
  recordingSessions.set(guildId, session);
}

/**
 * Записує одну "репліку" користувача: від початку мови до тиші ~300 мс.
 *
 * Discord віддає Opus-пакети → декодуємо в PCM → накопичуємо в segments.
 * offsetMs — час початку репліки відносно старту всієї сесії (для таймлайну).
 */
function recordUserSegment(session, userId) {
  session.activeUsers.add(userId);
  const offsetMs = Date.now() - session.startedAt;

  // Підписка на аудіо конкретного userId.
  // AfterSilence + 300ms: коли людина замовкла на 0.3 с — stream завершується (end).
  const opusStream = session.receiver.subscribe(userId, {
    end: {
      behavior: EndBehaviorType.AfterSilence,
      duration: 300,
    },
  });

  // Opus (стиснутий) → PCM s16le stereo 48kHz.
  // frameSize 960 = 20 мс при 48 kHz (типовий розмір кадру Discord).
  const decoder = new prism.opus.Decoder({
    rate: SAMPLE_RATE,
    channels: CHANNELS,
    frameSize: 960,
  });

  // Сюди складаємо всі PCM-шматки однієї репліки.
  const chunks = [];

  // Прибираємо user з activeUsers і знімаємо error-слухачі.
  const cleanup = () => {
    session.activeUsers.delete(userId);
    opusStream.removeListener('error', onError);
    decoder.removeListener('error', onError);
  };

  const onError = (error) => {
    console.error(`Recording error for user ${userId}:`, error.message);
    cleanup();
  };

  opusStream.on('error', onError);
  decoder.on('error', onError);

  // Ланцюжок: Opus stream → Decoder → data events з PCM.
  opusStream.pipe(decoder);
  decoder.on('data', (chunk) => chunks.push(chunk));

  // Коли тиша закінчила підписку — зберігаємо сегмент у сесію.
  decoder.once('end', () => {
    cleanup();
    if (chunks.length === 0) return;
    session.segments.push({
      userId,
      offsetMs,
      pcm: Buffer.concat(chunks),
    });
  });
}

/**
 * Завершує сесію запису:
 * - знімає speaking-listener
 * - чекає завершення активних підписок
 * - міксує всі сегменти в один WAV на диск
 * - опційно рве voice-з’єднання
 *
 * @returns {{ filePath: string|null, segments: Array, textChannelId: string|null }}
 */
async function finalizeRecording(guildId, { destroyConnection }) {
  const session = recordingSessions.get(guildId);

  // Більше не слухаємо нові "start speaking".
  if (session?.speakingHandler) {
    session.receiver.speaking.off('start', session.speakingHandler);
  }

  // Даємо час завершити поточні сегменти після тиші (до 5 с).
  if (session?.activeUsers.size) {
    await waitFor(() => session.activeUsers.size === 0, 5_000);
  }

  // Копіюємо сегменти перед видаленням сесії з Map.
  const segments = session?.segments ? [...session.segments] : [];
  recordingSessions.delete(guildId);

  let filePath = null;
  if (segments.length) {
    // Ім’я файлу: recording-<guildId>-<ISO-час>.wav
    // Двокрапки/крапки в ISO замінюємо, щоб шлях був валідний на Windows.
    const stamp = new Date(session.startedAt)
      .toISOString()
      .replace(/[:.]/g, '-');
    filePath = path.join(RECORDINGS_DIR, `recording-${guildId}-${stamp}.wav`);
    // Зводимо всіх спікерів у один стерео WAV зі збереженням таймінгу.
    const wav = mixSegmentsToWav(segments);
    fs.writeFileSync(filePath, wav);
    console.log(`Saved recording: ${filePath}`);
  }

  // Виходимо з голосового каналу.
  if (destroyConnection) {
    const connection = getVoiceConnection(guildId);
    if (connection) connection.destroy();
  }

  return {
    filePath,
    segments,
    textChannelId: session?.textChannelId || null,
  };
}

/**
 * Після збереження WAV:
 * 1) STT по кожному спікеру → текст з іменами
 * 2) LLM-підсумок (зміст розмови)
 * 3) Агент задач бере зміст → JSON задач
 * 4) надсилання підсумку й задач у текстовий канал
 * 5) підготовка списку файлів для вкладення у відповідь Discord
 */
async function processTranscriptAndSummary({
  filePath,
  segments,
  guild,
  textChannel,
}) {
  const files = [];
  const stats = fs.statSync(filePath);

  // Discord ліміт вкладення для звичайних ботів ~25 МБ (беремо 24 МБ із запасом).
  if (stats.size > 0 && stats.size <= 24 * 1024 * 1024) {
    files.push(filePath);
  }

  let transcript = null;
  let transcriptPath = null;
  let summaryPath = null;
  let tasksPath = null;
  let sttError = null;
  let summaryError = null;
  let tasksError = null;
  let trelloError = null;
  let summaryPosted = false;
  let tasksPosted = false;
  let trelloUploaded = false;
  let dmNotified = false;
  let dmError = null;

  // --- Крок 1: Speech-to-Text з іменами ---
  try {
    transcript = await transcribeWithSpeakers(segments, guild);
    // Поруч із WAV кладемо .txt з повним транскриптом.
    transcriptPath = filePath.replace(/\.wav$/i, '.txt');
    fs.writeFileSync(transcriptPath, transcript || '', 'utf8');
    files.push(transcriptPath);
  } catch (error) {
    console.error('STT failed:', error);
    sttError = error.message || 'невідома помилка';
    // Без транскрипту підсумок / агент задач не мають сенсу.
    return {
      files,
      transcript,
      transcriptPath,
      summaryPath,
      tasksPath,
      sttError,
      summaryError,
      tasksError,
      trelloError,
      summaryPosted,
      tasksPosted,
      trelloUploaded,
      dmNotified,
      dmError,
    };
  }

  // Порожній транскрипт (лише шум/тиша) — теж без підсумку.
  if (!transcript) {
    return {
      files,
      transcript,
      transcriptPath,
      summaryPath,
      tasksPath,
      sttError,
      summaryError,
      tasksError,
      trelloError,
      summaryPosted,
      tasksPosted,
      trelloUploaded,
      dmNotified,
      dmError,
    };
  }

  let summary = null;

  // --- Крок 2: Підсумок зустрічі через LLM (текст змісту) ---
  try {
    if (textChannel) {
      await textChannel.sendTyping?.().catch(() => {});
    }

    summary = await summarizeMeeting(transcript);
    summaryPath = filePath.replace(/\.wav$/i, '.summary.txt');
    fs.writeFileSync(summaryPath, summary, 'utf8');
    files.push(summaryPath);

    if (textChannel?.isTextBased?.() || textChannel?.send) {
      await sendEmbedMessage(
        textChannel,
        buildFollowUpEmbed(summary, { title: '📋 Follow-up розмови' }),
      );
      summaryPosted = true;
    }
  } catch (error) {
    console.error('Summary failed:', error);
    summaryError = error.message || 'невідома помилка';
  }

  // --- Крок 3: Агент задач — зміст → JSON задач ---
  if (summary) {
    try {
      if (textChannel) {
        await textChannel.sendTyping?.().catch(() => {});
      }

      const tasksPayload = await runTasksAgent(summary, {
        openai,
        model: TASKS_MODEL,
      });
      const tasksJson = JSON.stringify(tasksPayload, null, 2);
      tasksPath = filePath.replace(/\.wav$/i, '.tasks.json');
      fs.writeFileSync(tasksPath, tasksJson, 'utf8');
      // JSON лишаємо на диску, у Discord не відправляємо.

      if (textChannel?.isTextBased?.() || textChannel?.send) {
        await sendEmbedMessage(textChannel, buildTasksEmbed(tasksPayload.tasks));
        tasksPosted = true;
      }

      // --- Крок 4: підтвердження → Trello → DM ---
      if (tasksPayload.tasks.length && trelloApiKey && trelloToken) {
        if (!(textChannel?.isTextBased?.() || textChannel?.send)) {
          trelloError = 'Немає текстового каналу для підтвердження Trello';
        } else {
          try {
            const preferredMembers = [
              ...new Set((segments || []).map((segment) => segment.userId).filter(Boolean)),
            ].map((userId) => ({ userId }));

            const pushResult = await confirmAndPushTasksToTrello({
              channel: textChannel,
              tasks: tasksPayload.tasks,
              guild,
              transcriptPath,
              preferredMembers,
              requesterId: null,
              includeTasksEmbed: false,
              openai,
              model: TASKS_MODEL,
              summary,
              trelloConfig: {
                apiKey: trelloApiKey,
                token: trelloToken,
                apiBase: TRELLO_API_BASE,
                boardId: trelloBoardId,
                listId: trelloListId,
              },
            });

            if (pushResult.trelloResult) {
              const trelloReportPath = filePath.replace(/\.wav$/i, '.trello.json');
              fs.writeFileSync(
                trelloReportPath,
                JSON.stringify(pushResult.trelloResult, null, 2),
                'utf8',
              );
              files.push(trelloReportPath);
            }

            if (pushResult.status === 'confirmed') {
              trelloUploaded =
                !pushResult.trelloResult?.skipped &&
                (pushResult.trelloResult?.created?.length || 0) > 0;
              dmNotified = Boolean(pushResult.dmResult?.sent?.length);
              dmError = pushResult.dmError || null;
            } else if (pushResult.status === 'cancelled') {
              trelloError = 'скасовано користувачем';
            } else if (pushResult.status === 'timeout') {
              trelloError = 'час підтвердження вийшов';
            } else {
              trelloError = pushResult.error || 'помилка підтвердження Trello';
            }
          } catch (error) {
            console.error('Trello confirm/upload failed:', error);
            trelloError = error.message || 'невідома помилка';
            if (textChannel?.isTextBased?.() || textChannel?.send) {
              await sendEmbedMessage(
                textChannel,
                buildTrelloErrorEmbed(trelloError),
              );
            }
          }
        }
      } else if (tasksPayload.tasks.length && (!trelloApiKey || !trelloToken)) {
        trelloError = 'TRELLO_API_KEY / TRELLO_TOKEN відсутні';
      }
    } catch (error) {
      console.error('Tasks agent failed:', error);
      tasksError = error.message || 'невідома помилка';
    }
  }

  return {
    files,
    transcript,
    transcriptPath,
    summaryPath,
    tasksPath,
    sttError,
    summaryError,
    tasksError,
    trelloError,
    summaryPosted,
    tasksPosted,
    trelloUploaded,
    dmNotified,
    dmError,
  };
}

/**
 * Просить чат-модель зробити структурований протокол зустрічі українською:
 * Підсумок / Рішення / Задачі.
 *
 * temperature 0.2 — менше "творчості", більше вірності транскрипту.
 */
async function summarizeMeeting(transcript) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is missing in .env');
  }

  const completion = await openai.chat.completions.create({
    model: SUMMARY_MODEL,
    temperature: 0.2,
    messages: [
      {
        // System задає роль і жорсткий формат відповіді.
        role: 'system',
        content: [
          'Ти помічник для протоколів зустрічей.',
          'На основі транскрипту розмови зроби структурований зміст українською мовою.',
          'Використовуй саме такий формат:',
          '',
          '## Підсумок',
          'Короткий зміст розмови (3–6 речень).',
          '',
          '## Рішення',
          '- рішення 1',
          '',
          '## Задачі',
          '- [ ] задача (відповідальний, якщо згадується)',
          '',
          'Якщо в розділі немає змісту — напиши «Немає».',
          'Не вигадуй фактів, яких немає в транскрипті.',
          'Зберігай імена учасників, якщо вони важливі для рішень або задач.',
        ].join('\n'),
      },
      {
        // User передає сам транскрипт як вхідні дані.
        role: 'user',
        content: `Транскрипт розмови:\n\n${transcript}`,
      },
    ],
  });

  const text = completion.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error('Модель повернула порожній підсумок');
  }
  return text;
}

/**
 * Надсилає довгий текст у канал кількома повідомленнями,
 * якщо він довший за ліміт Discord.
 */
async function sendLongMessage(channel, content) {
  const chunks = splitDiscordMessage(content, DISCORD_MESSAGE_LIMIT);
  for (const chunk of chunks) {
    await channel.send(chunk);
  }
}

/**
 * Надсилає один або кілька Discord Embed у канал.
 */
async function sendEmbedMessage(channel, embeds) {
  if (!channel?.send) return;
  const list = (Array.isArray(embeds) ? embeds : [embeds]).filter(Boolean);
  if (!list.length) return;

  for (let i = 0; i < list.length; i += 10) {
    await channel.send({ embeds: list.slice(i, i + 10) });
  }
}

/**
 * Ріже текст на шматки ≤ limit символів.
 * Намагається різати по переносу рядка, щоб не розривати речення посередині.
 * Якщо зручного \n немає (дуже довгий рядок) — ріже жорстко по limit.
 */
function splitDiscordMessage(content, limit) {
  if (content.length <= limit) return [content];

  const chunks = [];
  let remaining = content;

  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    // Якщо найближчий \n надто близько до початку шматка — краще жорсткий cut.
    if (cut < limit * 0.5) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Транскрибує всі сегменти з прив’язкою до Discord-імен.
 *
 * Ідея: у Discord аудіо вже розділене по userId, тому "хто говорить"
 * ми знаємо точно — не треба вгадувати діаризацією по змішаному файлу.
 *
 * Результат виглядає так:
 * [00:02] Ім'я1: текст
 * [00:08] Ім'я2: текст
 */
async function transcribeWithSpeakers(segments, guild) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is missing in .env');
  }

  // Зливаємо близькі репліки одного юзера і відкидаємо занадто короткі.
  const utterances = mergeUtterances(segments).filter(
    (u) => u.pcm.length / BYTES_PER_MS >= MIN_SEGMENT_MS,
  );

  if (!utterances.length) return '';

  // Кеш імен, щоб не робити fetch одного member багато разів.
  const nameCache = new Map();
  const lines = [];

  // Послідовно: менше ризик rate-limit OpenAI, простіший порядок у тексті.
  for (const utterance of utterances) {
    const name = await resolveSpeakerName(guild, utterance.userId, nameCache);
    const text = await transcribePcm(utterance.pcm);
    if (!text) continue; // модель інколи повертає порожньо на шум
    lines.push(`[${formatTimestamp(utterance.offsetMs)}] ${name}: ${text}`);
  }

  return lines.join('\n');
}

/**
 * Об’єднує сусідні сегменти ОДНОГО користувача, якщо пауза між ними ≤ MERGE_GAP_MS.
 * Між ними вставляємо тишу відповідної довжини, щоб не злипались слова в STT.
 *
 * Навіщо: Discord ріже мову на багато коротких AfterSilence-сегментів;
 * менше API-викликів і природніші репліки в транскрипті.
 */
function mergeUtterances(segments) {
  const sorted = [...segments].sort((a, b) => a.offsetMs - b.offsetMs);
  const groups = [];

  for (const segment of sorted) {
    const last = groups[groups.length - 1];
    const lastEnd = last ? last.offsetMs + last.pcm.length / BYTES_PER_MS : 0;
    const gapMs = segment.offsetMs - lastEnd;

    // Той самий спікер і невелика пауза → дописуємо до попередньої репліки.
    if (last && last.userId === segment.userId && gapMs >= 0 && gapMs <= MERGE_GAP_MS) {
      // Кількість байт тиші вирівнюємо по FRAME_BYTES (повні стерео-семпли).
      const silenceBytes =
        Math.floor((gapMs * BYTES_PER_MS) / FRAME_BYTES) * FRAME_BYTES;
      const silence = silenceBytes > 0 ? Buffer.alloc(silenceBytes) : Buffer.alloc(0);
      last.pcm = Buffer.concat([last.pcm, silence, segment.pcm]);
      continue;
    }

    // Нова репліка (інший юзер або велика пауза).
    groups.push({
      userId: segment.userId,
      offsetMs: segment.offsetMs,
      pcm: segment.pcm,
    });
  }

  return groups;
}

/**
 * Перетворює Discord userId → читабельне ім’я на сервері.
 * Пріоритет: nickname сервера (displayName) → globalName → username.
 * Якщо member недоступний — fallback "User <id>".
 */
async function resolveSpeakerName(guild, userId, cache) {
  if (cache.has(userId)) return cache.get(userId);

  let name = `User ${userId}`;
  try {
    // Спочатку кеш guild.members, якщо немає — fetch з API.
    const member =
      guild.members.cache.get(userId) || (await guild.members.fetch(userId));
    name = member.displayName || member.user.globalName || member.user.username;
  } catch (error) {
    console.warn(`Could not resolve member ${userId}:`, error.message);
  }

  cache.set(userId, name);
  return name;
}

/**
 * Відправляє PCM у OpenAI gpt-transcribe.
 * Довгі репліки ріжемо на шматки під ліміт API (~25 МБ), тексти склеюємо.
 */
async function transcribePcm(pcm) {
  const chunks = splitPcmForStt(pcm, OPENAI_STT_MAX_BYTES);
  if (chunks.length > 1) {
    console.log(
      `STT: splitting utterance into ${chunks.length} chunks` +
        ` (${(pcm.length / (1024 * 1024)).toFixed(1)} MB PCM)`,
    );
  }

  const parts = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const text = await transcribePcmChunk(chunks[i], i);
    if (text) parts.push(text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Один шматок PCM → WAV → gpt-transcribe.
 */
async function transcribePcmChunk(pcm, index = 0) {
  const wav = encodeWav(pcm, SAMPLE_RATE, CHANNELS);
  if (wav.length > 25 * 1024 * 1024) {
    throw new Error(
      `STT chunk #${index + 1} still too large for OpenAI (${(wav.length / (1024 * 1024)).toFixed(1)} MB)`,
    );
  }

  const file = await toFile(wav, `utterance-${index + 1}.wav`, { type: 'audio/wav' });
  const transcription = await openai.audio.transcriptions.create({
    file,
    model: 'gpt-transcribe',
  });
  return (transcription.text || '').trim();
}

/**
 * Ріже PCM на шматки, щоб WAV кожного ≤ maxWavBytes.
 * Намагається різати по тиші в кінці вікна (до STT_SPLIT_LOOKBACK_MS).
 */
function splitPcmForStt(pcm, maxWavBytes = OPENAI_STT_MAX_BYTES) {
  if (!pcm?.length) return [];

  const headerBytes = 44;
  let maxPcmBytes = Math.max(FRAME_BYTES, maxWavBytes - headerBytes);
  maxPcmBytes = Math.floor(maxPcmBytes / FRAME_BYTES) * FRAME_BYTES;

  if (pcm.length <= maxPcmBytes) return [pcm];

  const lookbackBytes =
    Math.floor((STT_SPLIT_LOOKBACK_MS * BYTES_PER_MS) / FRAME_BYTES) * FRAME_BYTES;
  const chunks = [];
  let offset = 0;

  while (offset < pcm.length) {
    let end = Math.min(offset + maxPcmBytes, pcm.length);

    if (end < pcm.length) {
      const windowStart = Math.max(offset + FRAME_BYTES, end - lookbackBytes);
      const silenceCut = findSilenceSplitPoint(pcm, windowStart, end);
      if (silenceCut && silenceCut > offset) {
        end = silenceCut;
      }
      end = Math.floor(end / FRAME_BYTES) * FRAME_BYTES;
      if (end <= offset) {
        end = Math.min(offset + maxPcmBytes, pcm.length);
        end = Math.floor(end / FRAME_BYTES) * FRAME_BYTES;
      }
    }

    // Останній хвіст може бути невирівняний — беремо як є, encodeWav все одно прийме.
    if (end >= pcm.length) {
      chunks.push(pcm.subarray(offset));
      break;
    }

    chunks.push(pcm.subarray(offset, end));
    offset = end;
  }

  return chunks;
}

/**
 * Шукає в [from, to) кадр з майже нульовою амплітудою — місце безпечного розрізу.
 * Повертає байтовий offset кінця тихого кадру, або null.
 */
function findSilenceSplitPoint(pcm, from, to) {
  const start = Math.floor(from / FRAME_BYTES) * FRAME_BYTES;
  const end = Math.floor(to / FRAME_BYTES) * FRAME_BYTES;
  if (end - start < FRAME_BYTES) return null;

  // Поріг «тиші» для int16 (абсолютне значення семпла).
  const silenceThreshold = 200;
  let best = null;

  for (let i = end - FRAME_BYTES; i >= start; i -= FRAME_BYTES) {
    let loud = false;
    for (let s = 0; s < CHANNELS; s += 1) {
      const sample = pcm.readInt16LE(i + s * BYTES_PER_SAMPLE);
      if (Math.abs(sample) > silenceThreshold) {
        loud = true;
        break;
      }
    }
    if (!loud) {
      best = i + FRAME_BYTES;
      break;
    }
  }

  return best;
}

/**
 * Мілісекунди від старту запису → рядок mm:ss для транскрипту.
 * Приклад: 125000 → "02:05"
 */
function formatTimestamp(offsetMs) {
  const totalSec = Math.max(0, Math.floor(offsetMs / 1000));
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Збирає текст відповіді на /stop:
 * - статус збереження файлу
 * - чи надіслано підсумок / яка помилка
 * - скорочений або повний транскрипт (з урахуванням ліміту повідомлення)
 */
function buildStopReply({
  audioPath,
  transcript,
  transcriptPath,
  sttError,
  summaryError,
  summaryPosted,
  tasksError,
  tasksPosted,
  trelloError,
  trelloUploaded,
  dmNotified,
  dmError,
  audioAttached,
}) {
  const lines = [`Запис збережено: \`${path.basename(audioPath)}\``];

  // Якщо WAV завеликий для вкладення — показуємо шлях на диску.
  if (!audioAttached) {
    lines.push(`Файл: \`${audioPath}\``);
  }

  if (sttError) {
    lines.push(`STT не вдався: ${sttError}`);
    return lines.join('\n');
  }

  if (!transcript) {
    lines.push('Текст не розпізнано (тиша або незрозуміла мова).');
    return lines.join('\n');
  }

  if (summaryPosted) {
    lines.push('Підсумок (зміст розмови) надіслано в канал.');
  } else if (summaryError) {
    lines.push(`Підсумок не вдався: ${summaryError}`);
  }

  if (tasksPosted) {
    lines.push('Агент задач надіслав JSON (заголовок, відповідальний, дедлайн, зміст).');
  } else if (tasksError) {
    lines.push(`Агент задач не вдався: ${tasksError}`);
  }

  if (trelloUploaded) {
    lines.push('Картки задач створено в Trello після підтвердження.');
  } else if (trelloError) {
    lines.push(`Trello: ${trelloError}`);
  }

  if (dmNotified) {
    lines.push('Особисті задачі надіслано учасникам у DM.');
  } else if (dmError) {
    lines.push(`DM з задачами: ${dmError}`);
  }

  lines.push('', '**Транскрипт (хто що сказав):**');
  if (transcript.length <= DISCORD_MESSAGE_LIMIT) {
    lines.push(transcript);
  } else {
    // У відповіді slash-команди показуємо лише початок;
    // повний текст уже є у .txt вкладенні / на диску.
    lines.push(
      `${transcript.slice(0, DISCORD_MESSAGE_LIMIT)}…`,
      '',
      `Повний текст: \`${path.basename(transcriptPath)}\``,
    );
  }

  return lines.join('\n');
}

/**
 * Змішує сегменти різних користувачів в один PCM-таймлайн, потім пакує в WAV.
 *
 * Алгоритм:
 * 1) знаходимо загальну тривалість (найпізніший кінець сегмента)
 * 2) створюємо буфери сум і лічильників на кожен семпл
 * 3) додаємо семпли кожного сегмента з правильним зміщенням у часі
 * 4) якщо кілька людей говорили одночасно — беремо середнє (sums/counts)
 * 5) кліпаємо значення в діапазон int16 [-32768; 32767]
 *
 * Це дає один файл для прослуховування; для імен у тексті ми все одно
 * використовуємо окремі сегменти (transcribeWithSpeakers).
 */
function mixSegmentsToWav(segments) {
  const bytesPerMs = (SAMPLE_RATE * FRAME_BYTES) / 1000;
  let maxEndMs = 0;

  // Максимальний час кінця серед усіх сегментів = довжина міксу.
  for (const segment of segments) {
    const durationMs = segment.pcm.length / bytesPerMs;
    maxEndMs = Math.max(maxEndMs, segment.offsetMs + durationMs);
  }

  const totalFrames = Math.max(1, Math.ceil((maxEndMs * SAMPLE_RATE) / 1000));
  const totalSamples = totalFrames * CHANNELS;
  // Float64 для сум, щоб не переповнити int під час додавання кількох голосів.
  const sums = new Float64Array(totalSamples);
  // Скільки голосів потрапило в цей семпл (для усереднення).
  const counts = new Uint16Array(totalSamples);

  for (const segment of segments) {
    // Початковий індекс семпла = offset у часі * sampleRate * channels.
    const startSample =
      Math.floor((segment.offsetMs * SAMPLE_RATE) / 1000) * CHANNELS;

    // PCM little-endian int16: кожні 2 байти = 1 семпл одного каналу.
    for (let i = 0; i + 1 < segment.pcm.length; i += 2) {
      const sampleIndex = startSample + i / 2;
      if (sampleIndex >= totalSamples) break;
      sums[sampleIndex] += segment.pcm.readInt16LE(i);
      counts[sampleIndex] += 1;
    }
  }

  // Фінальний PCM: середнє по counts, з кліпінгом у int16.
  const pcm = Buffer.alloc(totalSamples * BYTES_PER_SAMPLE);
  for (let i = 0; i < totalSamples; i++) {
    let value = counts[i] > 0 ? sums[i] / counts[i] : 0;
    value = Math.max(-32768, Math.min(32767, Math.round(value)));
    pcm.writeInt16LE(value, i * BYTES_PER_SAMPLE);
  }

  return encodeWav(pcm, SAMPLE_RATE, CHANNELS);
}

/**
 * Пакує сирий PCM у WAV-контейнер (44-байтний RIFF-заголовок + data).
 * Без цього заголовка багато плеєрів і API не зрозуміють формат аудіо.
 *
 * Поля заголовка (стандартний PCM WAV):
 * - audio format = 1 (PCM)
 * - channels / sampleRate / byteRate / blockAlign / bitsPerSample=16
 */
function encodeWav(pcm, sampleRate, channels) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * BYTES_PER_SAMPLE;
  const blockAlign = channels * BYTES_PER_SAMPLE;

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4); // розмір файлу мінус 8 байт
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // розмір fmt-chunk
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * Чекає, доки predicate() стане true, або скінчиться timeoutMs.
 * Використовується, щоб дочекатись кінця активних audio-stream’ів перед міксом.
 * Полінг кожні 100 мс — достатньо для нашого кейсу.
 */
function waitFor(predicate, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate() || Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        resolve();
      }
    }, 100);
  });
}

/**
 * Учасники каналу без ботів.
 * Потрібно, щоб бот не вважав "канал зайнятим" лише через себе/інших ботів.
 */
function nonBotMembers(channel) {
  return channel.members.filter((member) => !member.user.bot);
}

/**
 * Якщо в голосовому каналі бота не лишилось людей:
 * - зберігаємо WAV
 * - робимо STT + підсумок
 * - надсилаємо підсумок у textChannel, звідки був /join
 *
 * Це запасний сценарій, коли забули натиснути /stop і всі просто вийшли.
 */
async function leaveIfEmpty(channel) {
  const connection = getVoiceConnection(channel.guild.id);
  // Бот не в цьому каналі / взагалі не підключений.
  if (!connection || connection.joinConfig.channelId !== channel.id) return;
  // Ще є люди — нічого не робимо.
  if (nonBotMembers(channel).size > 0) return;

  const result = await finalizeRecording(channel.guild.id, {
    destroyConnection: true,
  });
  // Ніхто не говорив — файлу немає, підсумок не будуємо.
  if (!result?.filePath) return;

  // Відновлюємо текстовий канал за збереженим id (може бути null).
  let textChannel = null;
  if (result.textChannelId) {
    textChannel = await channel.guild.channels
      .fetch(result.textChannelId)
      .catch(() => null);
  }

  await processTranscriptAndSummary({
    filePath: result.filePath,
    segments: result.segments,
    guild: channel.guild,
    textChannel,
  });
}

// Вхід у Discord з токеном. Після успіху спрацює ClientReady.
client.login(token);
