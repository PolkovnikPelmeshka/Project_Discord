/**
 * Follow-up оркестратор (справжній агент з function calling).
 *
 * На відміну від tasksAgent (який лише повертає JSON), тут модель сама
 * вирішує, які інструменти викликати:
 *   - create_trello_card  → створити картку в Trello
 *   - send_discord_message → надіслати DM учаснику
 *
 * Цикл: chat → tool_calls → виконати → результат назад у chat → … → фінальний текст.
 */

const { prepareTrelloContext } = require('../services/trelloTasks');
const {
  TOOL_DEFINITIONS,
  executeAgentTool,
} = require('../services/agentTools');

/** Захист від нескінченного циклу tool-викликів. */
const MAX_TOOL_ROUNDS = 12;

/**
 * Запускає оркестратор після підтвердження користувача в Discord.
 *
 * @param {object} options
 * @param {import('openai')} options.openai
 * @param {string} options.model
 * @param {string} options.summary — follow-up / підсумок зустрічі
 * @param {Array} [options.tasks] — підказка зі списком задач (від tasksAgent)
 * @param {import('discord.js').Guild} options.guild
 * @param {string|null} [options.transcriptPath]
 * @param {Array<{userId: string}>} [options.preferredMembers] — спікери з voice
 * @param {object} options.trelloConfig — ключі/дошка Trello
 */
async function runFollowUpOrchestrator({
  openai,
  model,
  summary,
  tasks = [],
  guild,
  transcriptPath = null,
  preferredMembers = [],
  trelloConfig,
}) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is missing — orchestrator cannot run');
  }

  // Один раз резолвимо дошку/список/учасників — інструменти перевикористовують ctx.trello.
  const trello = await prepareTrelloContext(trelloConfig);

  const ctx = {
    trello,
    guild,
    transcriptPath,
    preferredMembers,
    discordMembers: null,
    createdCards: [],
    sentDms: [],
    failedDms: [],
    actions: [],
  };

  const tasksHint = Array.isArray(tasks) && tasks.length
    ? JSON.stringify(tasks, null, 2)
    : '[]';

  const messages = [
    {
      role: 'system',
      content: [
        'Ти Follow-up оркестратор після зустрічі.',
        'Твоя мета: зафіксувати задачі в Trello і повідомити відповідальних у Discord.',
        'Використовуй інструменти:',
        '- create_trello_card — для КОЖНОЇ окремої задачі;',
        '- send_discord_message — особисте повідомлення учаснику з його задачами (можна згрупувати кілька задач в одне DM).',
        'Правила:',
        '1) Не вигадуй задач, яких немає в змісті / списку задач.',
        '2) Спочатку створи всі потрібні картки, потім надішли DM.',
        '3) У DM коротко перелічи задачі людини, дедлайни і посилання на картки, якщо вже є.',
        '4) attach_transcript=true для DM, якщо транскрипт доступний.',
        '5) Коли все зроблено — коротко підсумуй українською без нових tool-calls.',
        `Дошка Trello: ${trello.boardName} → список ${trello.listName}.`,
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        'Зміст зустрічі (follow-up):',
        summary || '—',
        '',
        'Витягнутий список задач (підказка, JSON):',
        tasksHint,
        '',
        transcriptPath
          ? 'Транскрипт доступний для вкладення в DM.'
          : 'Транскрипту для вкладення немає.',
        '',
        'Створи картки і надішли повідомлення відповідальним через інструменти.',
      ].join('\n'),
    },
  ];

  let finalText = '';

  // --- Agentic loop ---------------------------------------------------------
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const completion = await openai.chat.completions.create({
      model,
      temperature: 0.2,
      messages,
      tools: TOOL_DEFINITIONS,
      tool_choice: 'auto',
    });

    const choice = completion.choices?.[0];
    const message = choice?.message;
    if (!message) {
      throw new Error('Orchestrator: порожня відповідь моделі');
    }

    messages.push(message);

    const toolCalls = message.tool_calls || [];
    // Немає tool_calls → модель закінчила роботу (фінальний текст).
    if (!toolCalls.length) {
      finalText = String(message.content || '').trim();
      break;
    }

    // Виконуємо кожен tool-call і повертаємо результат моделі як role: tool.
    for (const call of toolCalls) {
      const name = call.function?.name;
      let args = {};
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        args = {};
      }

      const result = await executeAgentTool(name, args, ctx);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
  }

  return {
    finalText,
    createdCards: ctx.createdCards,
    sentDms: ctx.sentDms,
    failedDms: ctx.failedDms,
    actions: ctx.actions,
    boardName: trello.boardName,
    listName: trello.listName,
    // Формати, сумісні зі старими звітами / confirm-флоу.
    trelloResult: {
      created: ctx.createdCards,
      skipped: ctx.createdCards.length === 0,
      reason: ctx.createdCards.length ? null : 'Агент не створив карток',
      boardName: trello.boardName,
      listName: trello.listName,
      boardId: trello.boardId,
      listId: trello.listId,
    },
    dmResult: {
      sent: ctx.sentDms.map((item) => ({
        assignee: item.recipient,
        userId: item.userId,
        displayName: item.displayName,
        tasks: 1,
        transcriptAttached: item.transcriptAttached,
      })),
      unmatched: ctx.failedDms
        .filter((f) => /не знайдено/i.test(f.reason))
        .map((f) => f.recipient),
      failed: ctx.failedDms.map((f) => ({
        assignee: f.recipient,
        reason: f.reason,
      })),
      transcriptAttached: ctx.sentDms.some((d) => d.transcriptAttached),
    },
  };
}

module.exports = {
  runFollowUpOrchestrator,
  MAX_TOOL_ROUNDS,
};
