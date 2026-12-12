/**
 * Інструменти для Follow-up оркестратора (function calling).
 *
 * Модель бачить TOOL_DEFINITIONS і сама вирішує, що викликати.
 * executeAgentTool — єдиний entrypoint: валідація args → Trello/Discord API → лог у ctx.
 *
 * Важливо: тут немає бізнес-рішень «скільки карток» — це робить модель.
 * Код лише безпечно виконує один виклик за раз.
 */

const fs = require('fs');
const path = require('path');
const { AttachmentBuilder } = require('discord.js');
const { createOneTrelloCard } = require('./trelloTasks');
const {
  matchDiscordMember,
  resolvePreferredMembers,
} = require('./taskDmNotify');

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'create_trello_card',
      description:
        'Створює одну картку задачі на дошці Trello з описом, дедлайном і відповідальним.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: {
            type: 'string',
            description: 'Короткий заголовок картки українською',
          },
          description: {
            type: 'string',
            description: 'Деталі задачі українською',
          },
          assignee: {
            type: 'string',
            description:
              'Ім’я відповідального з розмови (Discord/Trello нік). Порожній рядок, якщо немає',
          },
          due: {
            type: 'string',
            description:
              'Дедлайн українською або ISO (YYYY-MM-DD), наприклад «18 грудня 2026». Порожній рядок, якщо немає',
          },
        },
        required: ['title', 'description', 'assignee', 'due'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_discord_message',
      description:
        'Надсилає особисте Discord-повідомлення (DM) учаснику з його задачами/нагадуванням. Можна прикріпити транскрипт.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          recipient: {
            type: 'string',
            description: 'Ім’я або нік учасника на Discord-сервері',
          },
          message: {
            type: 'string',
            description: 'Текст повідомлення українською',
          },
          attach_transcript: {
            type: 'boolean',
            description: 'Чи прикріпити повний транскрипт зустрічі (якщо є)',
          },
        },
        required: ['recipient', 'message', 'attach_transcript'],
      },
    },
  },
];

/**
 * Виконує один tool-call від моделі.
 * @param {string} name — create_trello_card | send_discord_message
 * @param {object} args — аргументи з JSON моделі
 * @param {object} ctx — спільний стан оркестратора (trello, guild, members, log…)
 */
async function executeAgentTool(name, args, ctx) {
  switch (name) {
    case 'create_trello_card':
      return createTrelloCardTool(args, ctx);
    case 'send_discord_message':
      return sendDiscordMessageTool(args, ctx);
    default:
      return { ok: false, error: `Невідомий інструмент: ${name}` };
  }
}

async function createTrelloCardTool(args, ctx) {
  if (!ctx.trello) {
    return { ok: false, error: 'Trello-контекст не підготовлено' };
  }

  try {
    const created = await createOneTrelloCard(ctx.trello, {
      title: args.title,
      description: args.description,
      assignee: args.assignee || null,
      due: args.due || null,
    });
    ctx.createdCards.push(created);
    ctx.actions.push({
      type: 'create_trello_card',
      ok: true,
      title: created.title,
      url: created.url,
      assignee: created.assignee,
    });
    return created;
  } catch (error) {
    const result = { ok: false, error: error.message || 'Trello error' };
    ctx.actions.push({ type: 'create_trello_card', ...result });
    return result;
  }
}

async function sendDiscordMessageTool(args, ctx) {
  if (!ctx.guild) {
    return { ok: false, error: 'Немає Discord guild для DM' };
  }

  const recipient = String(args.recipient || '').trim();
  const message = String(args.message || '').trim();
  if (!recipient || !message) {
    return { ok: false, error: 'Потрібні recipient і message' };
  }

  try {
    if (!ctx.discordMembers) {
      const preferred = await resolvePreferredMembers(
        ctx.guild,
        ctx.preferredMembers || [],
      );
      const all = await fetchMembers(ctx.guild);
      ctx.discordMembers = [...preferred, ...all];
    }

    const member = matchDiscordMember(recipient, ctx.discordMembers);
    if (!member) {
      const result = {
        ok: false,
        error: `Учасника «${recipient}» не знайдено на сервері`,
        unmatched: true,
      };
      ctx.failedDms.push({ recipient, reason: result.error });
      ctx.actions.push({ type: 'send_discord_message', ...result });
      return result;
    }

    const payload = { content: message.slice(0, 1900) };
    const attach =
      Boolean(args.attach_transcript) &&
      ctx.transcriptPath &&
      fs.existsSync(ctx.transcriptPath);

    if (attach) {
      payload.files = [
        new AttachmentBuilder(ctx.transcriptPath, {
          name: path.basename(ctx.transcriptPath) || 'transcript.txt',
          description: 'Повний транскрипт розмови',
        }),
      ];
    }

    await member.send(payload);

    const result = {
      ok: true,
      recipient,
      userId: member.id,
      displayName: member.displayName,
      transcriptAttached: attach,
    };
    ctx.sentDms.push(result);
    ctx.actions.push({ type: 'send_discord_message', ...result });
    return result;
  } catch (error) {
    const result = {
      ok: false,
      error: error.message || 'не вдалося надіслати DM',
      recipient,
    };
    ctx.failedDms.push({ recipient, reason: result.error });
    ctx.actions.push({ type: 'send_discord_message', ...result });
    return result;
  }
}

async function fetchMembers(guild) {
  try {
    if (guild.members.cache.size < (guild.memberCount || 0)) {
      await guild.members.fetch();
    }
  } catch (error) {
    console.warn('agentTools: could not fetch members:', error.message);
  }
  return [...guild.members.cache.values()].filter((m) => !m.user.bot);
}

module.exports = {
  TOOL_DEFINITIONS,
  executeAgentTool,
};
