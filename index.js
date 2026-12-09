require('dotenv').config();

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
} = require('@discordjs/voice');

const token = process.env.DISCORD_TOKEN;

if (!token) {
  console.error('DISCORD_TOKEN is missing in .env');
  process.exit(1);
}

// Slash-команди, які реєструються в Discord при старті бота.
const commands = [
  // /ping — проста перевірка, що бот онлайн і відповідає.
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Перевіряє, чи бот онлайн')
    .toJSON(),
  // /join — бот заходить у голосовий канал автора команди і повідомляє про початок запису.
  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Заходить у твій голосовий канал і повідомляє про початок запису')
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

// Після /join: якщо з голосового каналу бота вийшли всі люди — бот теж виходить.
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
    connection.destroy();
    return;
  }

  leaveIfEmpty(channel);
});

// Обробка slash-команд (/ping, /join).
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    // /ping: миттєва відповідь, щоб перевірити зв’язок із ботом.
    if (interaction.commandName === 'ping') {
      await interaction.reply('Pong!');
      return;
    }

    // /join: підключення до голосового каналу того, хто викликав команду.
    if (interaction.commandName === 'join') {
      await handleJoin(interaction);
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

// Логіка команди /join.
async function handleJoin(interaction) {
  // Команда працює лише на сервері, не в особистих повідомленнях.
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: 'Цю команду можна використати лише на сервері.',
      ephemeral: true,
    });
    return;
  }

  const member = interaction.member;
  // Канал, у якому зараз автор команди.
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

  await interaction.deferReply();

  // Підключення бота до того ж голосового каналу.
  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: interaction.guild.id,
    adapterCreator: interaction.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });

  await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

  // Повідомлення всім людям у каналі, що запис почався.
  const participants = voiceChannel.members.filter((m) => !m.user.bot);
  const mentions = participants.map((m) => `<@${m.id}>`).join(' ');
  const recordingNotice = mentions
    ? `${mentions}\nЗапис почався.`
    : 'Запис почався.';

  await voiceChannel.send(recordingNotice);
  await interaction.editReply(`Зайшов у ${voiceChannel}. Учасників повідомлено, що запис почався.`);

  leaveIfEmpty(voiceChannel);
}

function nonBotMembers(channel) {
  return channel.members.filter((member) => !member.user.bot);
}

// Виходить з каналу, якщо там не лишилось учасників (ботів не рахуємо).
function leaveIfEmpty(channel) {
  const connection = getVoiceConnection(channel.guild.id);
  if (!connection || connection.joinConfig.channelId !== channel.id) return;
  if (nonBotMembers(channel).size > 0) return;

  connection.destroy();
}

client.login(token);
