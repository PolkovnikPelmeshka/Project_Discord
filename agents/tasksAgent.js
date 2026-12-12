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
 *       "дедлайн": "..." | null,
 *       "зміст": "..."
 *     }
 *   ]
 * }
 */

async function runTasksAgent(summaryText, { openai, model }) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is missing — tasks agent cannot run');
  }

  const content = String(summaryText || '').trim();
  if (!content) {
    throw new Error('Tasks agent отримав порожній зміст розмови');
  }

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
          'Поверни ТІЛЬКИ валідний JSON такого вигляду:',
          '{',
          '  "tasks": [',
          '    {',
          '      "заголовок": "коротка назва задачі",',
          '      "відповідальний": "ім\'я учасника або null",',
          '      "дедлайн": "строк як у тексті або null",',
          '      "дедлайн_iso": "YYYY-MM-DD або null, якщо дату можна вивести",',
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

  return { tasks: normalizeTasks(parsed.tasks) };
}

function normalizeTasks(tasks) {
  if (!Array.isArray(tasks)) return [];

  return tasks
    .map((task) => {
      const item = task && typeof task === 'object' ? task : {};
      return {
        заголовок: String(item.заголовок || item.title || '').trim(),
        відповідальний: normalizeNullable(item.відповідальний ?? item.assignee),
        дедлайн: normalizeNullable(item.дедлайн ?? item.deadline),
        дедлайн_iso: normalizeNullable(item.дедлайн_iso ?? item.deadline_iso),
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
