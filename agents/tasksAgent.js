/**
 * Агент задач (Follow-up Tasks Agent).
 *
 * Вхід: текст змісту після розмови (підсумок / протокол).
 * Вихід: JSON зі списком задач:
 * {
 *   "tasks": [
 *     {
 *       "заголовок": "...",
 *       "відповідальний": "..." | null,
 *       "дедлайн": "15 грудня 2026" | null,
 *       "дедлайн_iso": "2026-12-15" | null,
 *       "зміст": "..."
 *     }
 *   ]
 * }
 */

const {
  normalizeDeadlineFields,
  todayContext,
} = require('../services/deadlineResolve');

async function runTasksAgent(summaryText, { openai, model, now } = {}) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is missing — tasks agent cannot run');
  }

  const content = String(summaryText || '').trim();
  if (!content) {
    throw new Error('Tasks agent отримав порожній зміст розмови');
  }

  const referenceNow = now || new Date();
  const today = todayContext(referenceNow);

  const completion = await openai.chat.completions.create({
    model,
    temperature: 0.1,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: [
          'Ти агент, який витягує задачі зі змісту однієї розмови/протоколу.',
          'Працюй лише з наданим текстом. Не вигадуй фактів.',
          `Сьогодні: ${today.display} (${today.weekday}), ISO ${today.iso}.`,
          'Дедлайни ЗАВЖДИ повертай як конкретну календарну дату:',
          '- «до п’ятниці» / «у п’ятницю» → найближча п’ятниця (число + місяць + рік);',
          '- «завтра», «через 3 дні», «наступного понеділка» → конкретна дата;',
          '- «15 грудня» без року → поточний рік;',
          '- у "дедлайн" пиши українською: «15 грудня 2026»;',
          '- у "дедлайн_iso" пиши YYYY-MM-DD.',
          'Поверни ТІЛЬКИ валідний JSON такого вигляду:',
          '{',
          '  "tasks": [',
          '    {',
          '      "заголовок": "коротка назва задачі",',
          '      "відповідальний": "ім\'я учасника або null",',
          '      "дедлайн": "15 грудня 2026 або null",',
          '      "дедлайн_iso": "YYYY-MM-DD або null",',
          '      "зміст": "деталі задачі українською"',
          '    }',
          '  ]',
          '}',
          'Якщо явних задач немає — поверни {"tasks":[]}.',
          'Для кожної задачі зберігай відповідального учасника розмови.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `Зміст після розмови:\n\n${content}`,
      },
    ],
  });

  const raw = completion.choices?.[0]?.message?.content?.trim();
  if (!raw) {
    throw new Error('Tasks agent: модель повернула порожню відповідь');
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Tasks agent: невалідний JSON від моделі (${error.message})`);
  }

  return { tasks: normalizeTasks(parsed.tasks, { now: referenceNow }) };
}

function normalizeTasks(tasks, options = {}) {
  if (!Array.isArray(tasks)) return [];

  return tasks
    .map((task) => {
      const item = task && typeof task === 'object' ? task : {};
      const deadline = normalizeDeadlineFields(
        item.дедлайн ?? item.deadline,
        item.дедлайн_iso ?? item.deadline_iso,
        options,
      );

      return {
        заголовок: String(item.заголовок || item.title || '').trim(),
        відповідальний: normalizeNullable(item.відповідальний ?? item.assignee),
        дедлайн: deadline.дедлайн,
        дедлайн_iso: deadline.дедлайн_iso,
        зміст: String(item.зміст || item.content || item.description || '').trim(),
      };
    })
    .filter((task) => task.заголовок || task.зміст);
}

function normalizeNullable(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text || text.toLowerCase() === 'null' || text === 'немає') return null;
  return text;
}

function formatTasksForDiscord(tasks) {
  if (!tasks.length) {
    return '📝 **Задачі**\n\nЯвних задач у змісті розмови немає.';
  }

  const lines = [`📝 **Задачі** (${tasks.length})`, ''];
  tasks.forEach((task, index) => {
    lines.push(`**${index + 1}. ${task.заголовок || 'Без назви'}**`);
    lines.push(`• Відповідальний: ${task.відповідальний || '—'}`);
    lines.push(`• Дедлайн: ${task.дедлайн || '—'}`);
    lines.push(`• Зміст: ${task.зміст || '—'}`);
    lines.push('');
  });

  return lines.join('\n').trim();
}

module.exports = {
  runTasksAgent,
  formatTasksForDiscord,
  normalizeTasks,
};
