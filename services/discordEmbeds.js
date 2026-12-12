/**
 * Discord Embed-и для Follow-up → задачі → Trello.
 */

const { EmbedBuilder } = require('discord.js');

const COLORS = {
  followUp: 0x5865f2, // Discord blurple
  tasks: 0xf0b232, // gold
  trello: 0x0079bf, // Trello blue
  success: 0x3ba55d, // green
  error: 0xed4245, // red
};

const SECTION_EMOJI = {
  підсумок: '📝',
  summary: '📝',
  рішення: '✅',
  decisions: '✅',
  задачі: '🎯',
  tasks: '🎯',
  action: '🎯',
  next: '➡️',
  ризики: '⚠️',
  risks: '⚠️',
};

function truncate(text, max) {
  const value = String(text || '').trim();
  if (!value) return '—';
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

/**
 * Ріже markdown-розділи "## Заголовок" на поля embed.
 */
function parseMarkdownSections(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];

  const parts = raw.split(/^##\s+/m).filter(Boolean);
  if (parts.length <= 1 && !/^##\s+/m.test(raw)) {
    return [];
  }

  return parts
    .map((part) => {
      const nl = part.indexOf('\n');
      const name = (nl === -1 ? part : part.slice(0, nl)).trim();
      const value = (nl === -1 ? '' : part.slice(nl + 1)).trim();
      if (!name) return null;
      return { name, value: value || '—' };
    })
    .filter(Boolean);
}

function sectionFieldName(heading) {
  const key = heading.trim().toLowerCase();
  const emoji =
    SECTION_EMOJI[key] ||
    Object.entries(SECTION_EMOJI).find(([k]) => key.includes(k))?.[1] ||
    '📌';
  return `${emoji} ${heading}`.slice(0, 256);
}

/**
 * Embed для Follow-up / підсумку розмови.
 */
function buildFollowUpEmbed(summary, options = {}) {
  const {
    title = '📋 Follow-up',
    footer = null,
    color = COLORS.followUp,
  } = options;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setTimestamp();

  if (footer) embed.setFooter({ text: footer });

  const sections = parseMarkdownSections(summary);
  if (sections.length) {
    for (const section of sections.slice(0, 25)) {
      embed.addFields({
        name: sectionFieldName(section.name),
        value: truncate(section.value, 1024),
        inline: false,
      });
    }
  } else {
    embed.setDescription(truncate(summary, 4096));
  }

  return embed;
}

/**
 * Embed зі списком задач (одне поле на задачу).
 */
function buildTasksEmbed(tasks, options = {}) {
  const { title = '🎯 Задачі з Follow-up', color = COLORS.tasks } = options;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setTimestamp();

  if (!tasks?.length) {
    embed.setDescription('Явних задач у змісті розмови немає.');
    return embed;
  }

  embed.setDescription(`Знайдено **${tasks.length}** задач(і) для Trello.`);

  for (const [index, task] of tasks.slice(0, 25).entries()) {
    const assignee = task.відповідальний || 'не призначено';
    const due = task.дедлайн || 'без дедлайну';
    const body = task.зміст || '—';
    const name = `📌 ${index + 1}. ${task.заголовок || 'Без назви'}`.slice(0, 256);
    const value = [
      `👤 **Відповідальний:** ${assignee}`,
      `⏰ **Дедлайн:** ${due}`,
      `📄 **Зміст:** ${truncate(body, 800)}`,
    ].join('\n');

    embed.addFields({ name, value: truncate(value, 1024), inline: false });
  }

  if (tasks.length > 25) {
    embed.setFooter({ text: `Показано 25 з ${tasks.length} задач` });
  }

  return embed;
}

/**
 * Embed звіту про створення карток у Trello.
 */
function buildTrelloUploadEmbed(result, options = {}) {
  if (result?.skipped) {
    return new EmbedBuilder()
      .setColor(COLORS.error)
      .setTitle('📥 Trello')
      .setDescription(result.reason || 'Нічого не створено')
      .setTimestamp();
  }

  const {
    title = '📥 Follow-up → Trello',
    color = COLORS.trello,
  } = options;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(
      [
        `✅ Створено карток: **${result.created.length}**`,
        `🗂 Дошка: **${result.boardName}**`,
        `📂 Список: **${result.listName}**`,
      ].join('\n'),
    )
    .setTimestamp();

  for (const [index, item] of (result.created || []).slice(0, 25).entries()) {
    const member = item.memberMatched
      ? `👤 ${item.assignee}`
      : item.assignee
        ? `👤 ${item.assignee} _(немає на дошці)_`
        : '👤 не призначено';
    const due = item.due ? `⏰ ${item.due.slice(0, 10)}` : '⏰ без дедлайну';
    const link = item.url ? `[відкрити картку](${item.url})` : '—';

    embed.addFields({
      name: `🃏 ${index + 1}. ${truncate(item.title, 200)}`.slice(0, 256),
      value: `${member}\n${due}\n🔗 ${link}`,
      inline: true,
    });
  }

  return embed;
}

function buildTrelloErrorEmbed(message) {
  return new EmbedBuilder()
    .setColor(COLORS.error)
    .setTitle('📥 Trello — помилка')
    .setDescription(`Не вдалося створити картки.\n\`\`\`${truncate(message, 900)}\`\`\``)
    .setTimestamp();
}

/**
 * Особистий embed у DM: лише задачі цього учасника + лінки на Trello.
 */
function buildPersonalTasksEmbed(tasks, options = {}) {
  const {
    assigneeName = 'учасник',
    boardName = null,
    listName = null,
    hasTranscript = false,
    color = COLORS.success,
  } = options;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`📬 Твої задачі після Follow-up`)
    .setDescription(
      [
        `Привіт, **${assigneeName}**!`,
        `Ось ${tasks.length} задач(і), закріплені за тобою.`,
        boardName || listName
          ? `🗂 ${[boardName, listName].filter(Boolean).join(' → ')}`
          : null,
        hasTranscript ? '📎 У вкладенні — повний транскрипт розмови.' : null,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .setTimestamp();

  for (const [index, task] of tasks.slice(0, 25).entries()) {
    const due = task.дедлайн || (task.due ? String(task.due).slice(0, 10) : null) || 'без дедлайну';
    const body = task.зміст || '—';
    const link = task.url ? `[відкрити в Trello](${task.url})` : null;
    const value = [
      `⏰ **Дедлайн:** ${due}`,
      `📄 **Зміст:** ${truncate(body, 700)}`,
      link ? `🔗 ${link}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    embed.addFields({
      name: `🎯 ${index + 1}. ${truncate(task.title || 'Без назви', 200)}`.slice(0, 256),
      value: truncate(value, 1024),
      inline: false,
    });
  }

  if (tasks.length > 25) {
    embed.setFooter({ text: `Показано 25 з ${tasks.length} задач` });
  }

  return embed;
}

/**
 * Відповідь /ask по останній зустрічі.
 */
function buildAskEmbed({
  question,
  answer,
  meetingId = null,
  hasSummary = false,
  hasTranscript = false,
}) {
  const sources = [
    hasSummary ? 'follow-up' : null,
    hasTranscript ? 'транскрипт' : null,
  ].filter(Boolean);

  const embed = new EmbedBuilder()
    .setColor(COLORS.followUp)
    .setTitle('💬 Питання по зустрічі')
    .addFields({
      name: '❓ Питання',
      value: truncate(question, 1024),
      inline: false,
    })
    .setTimestamp();

  if (answer.length <= 1024) {
    embed.addFields({
      name: '🤖 Відповідь',
      value: answer,
      inline: false,
    });
  } else {
    embed.setDescription(truncate(answer, 4096));
  }

  const footerParts = [];
  if (meetingId) footerParts.push(`зустріч: ${meetingId}`);
  if (sources.length) footerParts.push(`джерела: ${sources.join(' + ')}`);
  if (footerParts.length) embed.setFooter({ text: footerParts.join(' · ') });

  return embed;
}

/**
 * Список минулих зустрічей для /history.
 * Повертає масив embed-ів (по кілька зустрічей у кожному).
 */
function buildHistoryEmbeds(meetings, options = {}) {
  const { limitShown = meetings.length } = options;

  if (!meetings?.length) {
    return [
      new EmbedBuilder()
        .setColor(COLORS.followUp)
        .setTitle('🗂 Історія зустрічей')
        .setDescription('Збережених зустрічей ще немає. Зроби запис (/join → /stop).')
        .setTimestamp(),
    ];
  }

  const embeds = [];
  const chunkSize = 8;

  for (let offset = 0; offset < meetings.length; offset += chunkSize) {
    const chunk = meetings.slice(offset, offset + chunkSize);
    const embed = new EmbedBuilder()
      .setColor(COLORS.followUp)
      .setTimestamp();

    if (offset === 0) {
      embed
        .setTitle('🗂 Історія зустрічей')
        .setDescription(
          `Останні **${limitShown}** зустрічі з підсумками (новіші зверху).`,
        );
    } else {
      embed.setTitle(`🗂 Історія зустрічей (${offset + 1}–${offset + chunk.length})`);
    }

    for (const [index, meeting] of chunk.entries()) {
      const n = offset + index + 1;
      const when = formatHistoryWhen(meeting.when);
      const source =
        meeting.source === 'test'
          ? 'тест'
          : meeting.source === 'recording'
            ? 'голос'
            : 'файл';
      const name = `${n}. ${truncate(meeting.title || 'Зустріч', 200)}`.slice(0, 256);
      const value = [
        `🕒 ${when} · ${source}`,
        `📝 ${truncate(meeting.preview || 'Немає підсумку', 850)}`,
        meeting.id ? `\`${truncate(meeting.id, 60)}\`` : null,
      ]
        .filter(Boolean)
        .join('\n');

      embed.addFields({ name, value: truncate(value, 1024), inline: false });
    }

    embeds.push(embed);
  }

  return embeds;
}

function formatHistoryWhen(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return 'без дати';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Відкриті картки користувача з Trello (/mytasks).
 */
function buildMyTasksEmbed(result, { displayName } = {}) {
  const who = displayName || result?.member?.fullName || 'ти';

  if (!result?.matched) {
    return new EmbedBuilder()
      .setColor(COLORS.error)
      .setTitle('📋 Мої задачі в Trello')
      .setDescription(
        [
          `Не знайшов тебе серед учасників дошки **${result?.boardName || 'Trello'}**.`,
          result?.triedNames?.length
            ? `Шукав за: ${result.triedNames.map((n) => `\`${n}\``).join(', ')}`
            : null,
          'Додай свій акаунт на дошку або вирівняй Discord-нік з Trello username/full name.',
        ]
          .filter(Boolean)
          .join('\n'),
      )
      .setTimestamp();
  }

  const cards = result.cards || [];
  const embed = new EmbedBuilder()
    .setColor(COLORS.trello)
    .setTitle('📋 Мої відкриті задачі')
    .setDescription(
      [
        `👤 **${who}** → Trello **${result.member.fullName || result.member.username}**`,
        `🗂 Дошка: **${result.boardName}**`,
        cards.length
          ? `Відкритих карток: **${cards.length}**`
          : 'Відкритих карток немає 🎉',
      ].join('\n'),
    )
    .setTimestamp();

  for (const [index, card] of cards.slice(0, 25).entries()) {
    const due = card.due
      ? `⏰ ${String(card.due).slice(0, 10)}${card.dueComplete ? ' ✅' : ''}`
      : '⏰ без дедлайну';
    const labels = card.labels?.length ? `🏷 ${card.labels.join(', ')}` : null;
    const link = card.url ? `[відкрити](${card.url})` : null;
    const desc = card.desc ? truncate(card.desc.replace(/\s+/g, ' '), 180) : null;

    embed.addFields({
      name: `${index + 1}. ${truncate(card.name || 'Без назви', 200)}`.slice(0, 256),
      value: truncate(
        [
          `📂 ${card.listName}`,
          due,
          labels,
          desc ? `📄 ${desc}` : null,
          link ? `🔗 ${link}` : null,
        ]
          .filter(Boolean)
          .join('\n'),
        1024,
      ),
      inline: false,
    });
  }

  if (cards.length > 25) {
    embed.setFooter({ text: `Показано 25 з ${cards.length}` });
  }

  return embed;
}

/**
 * Звіт роботи оркестратора (function calling).
 */
function buildOrchestratorEmbed(result) {
  const cards = result?.createdCards || result?.trelloResult?.created || [];
  const dms = result?.sentDms || result?.dmResult?.sent || [];
  const failed = result?.failedDms || result?.dmResult?.failed || [];

  const embed = new EmbedBuilder()
    .setColor(COLORS.success)
    .setTitle('🤖 Агент Follow-up (function calling)')
    .setDescription(
      [
        result?.finalText ? truncate(result.finalText, 800) : null,
        `🃏 Карток: **${cards.length}**`,
        `📬 DM: **${dms.length}**` + (failed.length ? ` (помилок: ${failed.length})` : ''),
        result?.boardName
          ? `🗂 ${result.boardName}${result.listName ? ` → ${result.listName}` : ''}`
          : null,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .setTimestamp();

  for (const [index, card] of cards.slice(0, 10).entries()) {
    embed.addFields({
      name: `🃏 ${index + 1}. ${truncate(card.title || 'Картка', 200)}`.slice(0, 256),
      value: [
        card.assignee ? `👤 ${card.assignee}` : '👤 —',
        card.url ? `🔗 [Trello](${card.url})` : null,
      ]
        .filter(Boolean)
        .join('\n'),
      inline: true,
    });
  }

  if (dms.length) {
    embed.addFields({
      name: '📬 Кому надіслано DM',
      value: truncate(
        dms.map((d) => `<@${d.userId || d.id}>`).join(', '),
        1024,
      ),
      inline: false,
    });
  }

  return embed;
}

module.exports = {
  COLORS,
  buildFollowUpEmbed,
  buildTasksEmbed,
  buildTrelloUploadEmbed,
  buildTrelloErrorEmbed,
  buildPersonalTasksEmbed,
  buildAskEmbed,
  buildHistoryEmbeds,
  buildOrchestratorEmbed,
  buildMyTasksEmbed,
};
