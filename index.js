require('dotenv').config();

const fs = require('fs');
const path = require('path');
const {
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ChannelType,
} = require('discord.js');
const {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
  getVoiceConnection,
  EndBehaviorType,
} = require('@discordjs/voice');
const prism = require('prism-media');
const OpenAI = require('openai');
const { toFile } = require('openai');

const token = process.env.DISCORD_TOKEN;
const openaiApiKey = process.env.OPENAI_API_KEY;
const RECORDINGS_DIR = path.join(__dirname, 'recordings');
const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 2;
const FRAME_BYTES = CHANNELS * BYTES_PER_SAMPLE;
const BYTES_PER_MS = (SAMPLE_RATE * FRAME_BYTES) / 1000;
const DISCORD_MESSAGE_LIMIT = 1900;
const MIN_SEGMENT_MS = 250;
const MERGE_GAP_MS = 1_500;

if (!token) {
  console.error('DISCORD_TOKEN is missing in .env');
  process.exit(1);
}

const openai = openaiApiKey
  ? new OpenAI({ apiKey: openaiApiKey })
  : null;

fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

// guildId -> активна сесія запису
const recordingSessions = new Map();

const commands = [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Перевіряє, чи бот онлайн')
    .toJSON(),
  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Заходить у твій голосовий канал і починає запис')
    .toJSON(),
  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Зупиняє запис, зберігає аудіо, робить STT і виходить з каналу')
    .toJSON(),
];

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);

  const rest = new REST({ version: '10' }).setToken(token);
  await rest.put(Routes.applicationCommands(readyClient.user.id), {
    body: commands,
  });

  console.log('Slash commands registered');
});

// Якщо з каналу бота вийшли всі люди — зберігаємо запис і виходимо.
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guild = oldState.guild ?? newState.guild;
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

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    if (interaction.commandName === 'ping') {
      await interaction.reply('Pong!');
      return;
    }

    if (interaction.commandName === 'join') {
      await handleJoin(interaction);
      return;
    }

    if (interaction.commandName === 'stop') {
      await handleStop(interaction);
    }
  } catch (error) {
    console.error(error);
    const message = 'Не вдалося виконати команду.';
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content: message, ephemeral: true });
    } else {
      await interaction.reply({ content: message, ephemeral: true });
    }
  }
});

async function handleJoin(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: 'Цю команду можна використати лише на сервері.',
      ephemeral: true,
    });
    return;
  }

  const member = interaction.member;
  const voiceChannel = member.voice?.channel;

  if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) {
    await interaction.reply({
      content: 'Спочатку зайди в голосовий канал, а потім використай /join.',
      ephemeral: true,
    });
    return;
  }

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

  if (recordingSessions.has(interaction.guild.id)) {
    await interaction.reply({
      content: 'Запис уже йде. Спочатку зупини його командою /stop.',
      ephemeral: true,
    });
    return;
  }

  await interaction.deferReply();

  const existing = getVoiceConnection(interaction.guild.id);
  if (existing) existing.destroy();

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: interaction.guild.id,
    adapterCreator: interaction.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: true,
  });

  await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  startRecording(connection, interaction.guild.id, voiceChannel.id);

  const participants = voiceChannel.members.filter((m) => !m.user.bot);
  const mentions = participants.map((m) => `<@${m.id}>`).join(' ');
  const recordingNotice = mentions
    ? `${mentions}\nЗапис почався.`
    : 'Запис почався.';

  await voiceChannel.send(recordingNotice);
  await interaction.editReply(
    `Зайшов у ${voiceChannel} і почав запис. Зупинити: /stop`,
  );

  await leaveIfEmpty(voiceChannel);
}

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

  if (!session && !connection) {
    await interaction.reply({
      content: 'Бот зараз не в голосовому каналі і нічого не записує.',
      ephemeral: true,
    });
    return;
  }

  await interaction.deferReply();

  const result = await finalizeRecording(interaction.guild.id, {
    destroyConnection: true,
  });

  if (!result?.filePath) {
    await interaction.editReply('Запис зупинено. Аудіо не збережено (ніхто не говорив).');
    return;
  }

  await interaction.editReply('Запис збережено. Розпізнаю мову по спікерах (STT)...');

  const stats = fs.statSync(result.filePath);
  const files = [];

  // Discord ліміт вкладення для ботів ~25 МБ
  if (stats.size > 0 && stats.size <= 24 * 1024 * 1024) {
    files.push(result.filePath);
  }

  let transcript = null;
  let transcriptPath = null;
  let sttError = null;

  try {
    transcript = await transcribeWithSpeakers(result.segments, interaction.guild);
    transcriptPath = result.filePath.replace(/\.wav$/i, '.txt');
    fs.writeFileSync(transcriptPath, transcript || '', 'utf8');
    files.push(transcriptPath);
  } catch (error) {
    console.error('STT failed:', error);
    sttError = error.message || 'невідома помилка';
  }

  const reply = {
    content: buildStopReply({
      audioPath: result.filePath,
      transcript,
      transcriptPath,
      sttError,
      audioAttached: files.includes(result.filePath),
    }),
  };

  if (files.length) reply.files = files;
  await interaction.editReply(reply);
}

function startRecording(connection, guildId, channelId) {
  const session = {
    guildId,
    channelId,
    startedAt: Date.now(),
    segments: [],
    activeUsers: new Set(),
    speakingHandler: null,
    receiver: connection.receiver,
  };

  const onSpeakingStart = (userId) => {
    if (session.activeUsers.has(userId)) return;
    recordUserSegment(session, userId);
  };

  session.speakingHandler = onSpeakingStart;
  connection.receiver.speaking.on('start', onSpeakingStart);
  recordingSessions.set(guildId, session);
}

function recordUserSegment(session, userId) {
  session.activeUsers.add(userId);
  const offsetMs = Date.now() - session.startedAt;

  const opusStream = session.receiver.subscribe(userId, {
    end: {
      behavior: EndBehaviorType.AfterSilence,
      duration: 300,
    },
  });

  const decoder = new prism.opus.Decoder({
    rate: SAMPLE_RATE,
    channels: CHANNELS,
    frameSize: 960,
  });

  const chunks = [];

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

  opusStream.pipe(decoder);
  decoder.on('data', (chunk) => chunks.push(chunk));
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

async function finalizeRecording(guildId, { destroyConnection }) {
  const session = recordingSessions.get(guildId);
  if (session?.speakingHandler) {
    session.receiver.speaking.off('start', session.speakingHandler);
  }

  // Даємо час завершити поточні сегменти після тиші.
  if (session?.activeUsers.size) {
    await waitFor(() => session.activeUsers.size === 0, 5_000);
  }

  const segments = session?.segments ? [...session.segments] : [];
  recordingSessions.delete(guildId);

  let filePath = null;
  if (segments.length) {
    const stamp = new Date(session.startedAt)
      .toISOString()
      .replace(/[:.]/g, '-');
    filePath = path.join(RECORDINGS_DIR, `recording-${guildId}-${stamp}.wav`);
    const wav = mixSegmentsToWav(segments);
    fs.writeFileSync(filePath, wav);
    console.log(`Saved recording: ${filePath}`);
  }

  if (destroyConnection) {
    const connection = getVoiceConnection(guildId);
    if (connection) connection.destroy();
  }

  return { filePath, segments };
}

async function transcribeWithSpeakers(segments, guild) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is missing in .env');
  }

  const utterances = mergeUtterances(segments).filter(
    (u) => u.pcm.length / BYTES_PER_MS >= MIN_SEGMENT_MS,
  );

  if (!utterances.length) return '';

  const nameCache = new Map();
  const lines = [];

  for (const utterance of utterances) {
    const name = await resolveSpeakerName(guild, utterance.userId, nameCache);
    const text = await transcribePcm(utterance.pcm);
    if (!text) continue;
    lines.push(`[${formatTimestamp(utterance.offsetMs)}] ${name}: ${text}`);
  }

  return lines.join('\n');
}

function mergeUtterances(segments) {
  const sorted = [...segments].sort((a, b) => a.offsetMs - b.offsetMs);
  const groups = [];

  for (const segment of sorted) {
    const last = groups[groups.length - 1];
    const lastEnd = last ? last.offsetMs + last.pcm.length / BYTES_PER_MS : 0;
    const gapMs = segment.offsetMs - lastEnd;

    if (last && last.userId === segment.userId && gapMs >= 0 && gapMs <= MERGE_GAP_MS) {
      const silenceBytes =
        Math.floor((gapMs * BYTES_PER_MS) / FRAME_BYTES) * FRAME_BYTES;
      const silence = silenceBytes > 0 ? Buffer.alloc(silenceBytes) : Buffer.alloc(0);
      last.pcm = Buffer.concat([last.pcm, silence, segment.pcm]);
      continue;
    }

    groups.push({
      userId: segment.userId,
      offsetMs: segment.offsetMs,
      pcm: segment.pcm,
    });
  }

  return groups;
}

async function resolveSpeakerName(guild, userId, cache) {
  if (cache.has(userId)) return cache.get(userId);

  let name = `User ${userId}`;
  try {
    const member =
      guild.members.cache.get(userId) || (await guild.members.fetch(userId));
    name = member.displayName || member.user.globalName || member.user.username;
  } catch (error) {
    console.warn(`Could not resolve member ${userId}:`, error.message);
  }

  cache.set(userId, name);
  return name;
}

async function transcribePcm(pcm) {
  const wav = encodeWav(pcm, SAMPLE_RATE, CHANNELS);
  const file = await toFile(wav, 'utterance.wav', { type: 'audio/wav' });
  const transcription = await openai.audio.transcriptions.create({
    file,
    model: 'gpt-transcribe',
  });
  return (transcription.text || '').trim();
}

function formatTimestamp(offsetMs) {
  const totalSec = Math.max(0, Math.floor(offsetMs / 1000));
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function buildStopReply({
  audioPath,
  transcript,
  transcriptPath,
  sttError,
  audioAttached,
}) {
  const lines = [`Запис збережено: \`${path.basename(audioPath)}\``];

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

  lines.push('', '**Транскрипт (хто що сказав):**');
  if (transcript.length <= DISCORD_MESSAGE_LIMIT) {
    lines.push(transcript);
  } else {
    lines.push(
      `${transcript.slice(0, DISCORD_MESSAGE_LIMIT)}…`,
      '',
      `Повний текст: \`${path.basename(transcriptPath)}\``,
    );
  }

  return lines.join('\n');
}

function mixSegmentsToWav(segments) {
  const bytesPerMs = (SAMPLE_RATE * FRAME_BYTES) / 1000;
  let maxEndMs = 0;

  for (const segment of segments) {
    const durationMs = segment.pcm.length / bytesPerMs;
    maxEndMs = Math.max(maxEndMs, segment.offsetMs + durationMs);
  }

  const totalFrames = Math.max(1, Math.ceil((maxEndMs * SAMPLE_RATE) / 1000));
  const totalSamples = totalFrames * CHANNELS;
  const sums = new Float64Array(totalSamples);
  const counts = new Uint16Array(totalSamples);

  for (const segment of segments) {
    const startSample =
      Math.floor((segment.offsetMs * SAMPLE_RATE) / 1000) * CHANNELS;

    for (let i = 0; i + 1 < segment.pcm.length; i += 2) {
      const sampleIndex = startSample + i / 2;
      if (sampleIndex >= totalSamples) break;
      sums[sampleIndex] += segment.pcm.readInt16LE(i);
      counts[sampleIndex] += 1;
    }
  }

  const pcm = Buffer.alloc(totalSamples * BYTES_PER_SAMPLE);
  for (let i = 0; i < totalSamples; i++) {
    let value = counts[i] > 0 ? sums[i] / counts[i] : 0;
    value = Math.max(-32768, Math.min(32767, Math.round(value)));
    pcm.writeInt16LE(value, i * BYTES_PER_SAMPLE);
  }

  return encodeWav(pcm, SAMPLE_RATE, CHANNELS);
}

function encodeWav(pcm, sampleRate, channels) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * BYTES_PER_SAMPLE;
  const blockAlign = channels * BYTES_PER_SAMPLE;

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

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

function nonBotMembers(channel) {
  return channel.members.filter((member) => !member.user.bot);
}

async function leaveIfEmpty(channel) {
  const connection = getVoiceConnection(channel.guild.id);
  if (!connection || connection.joinConfig.channelId !== channel.id) return;
  if (nonBotMembers(channel).size > 0) return;

  await finalizeRecording(channel.guild.id, { destroyConnection: true });
}

client.login(token);
