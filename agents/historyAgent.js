/**
 * Агент історії зустрічей (/history).
 *
 * listMeetings читає recordings/*.summary.txt;
 * опційно LLM робить короткий огляд поверх уже зібраних preview.
 */

const { listMeetings } = require('../services/lastMeeting');

/**
 * @returns {Promise<{
 *   meetings: Array,
 *   overview: string|null,
 * }>}
 */
async function runHistoryAgent(recordingsDir, { openai, model, guildId, limit = 3 } = {}) {
  const meetings = listMeetings(recordingsDir, { guildId, limit });
  if (!meetings.length) {
    return { meetings: [], overview: null };
  }

  // Без OpenAI — лише структурований список із файлів.
  if (!openai) {
    return { meetings, overview: null };
  }

  const catalog = meetings
    .map((meeting, index) => {
      return [
        `${index + 1}. [${meeting.id}]`,
        `Дата: ${meeting.when?.toISOString?.() || 'невідомо'}`,
        `Заголовок: ${meeting.title}`,
        `Підсумок: ${meeting.preview}`,
      ].join('\n');
    })
    .join('\n\n');

  try {
    const completion = await openai.chat.completions.create({
      model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: [
            'Ти агент історії зустрічей Follow-up Bot.',
            'На основі списку зустрічей зроби короткий огляд українською.',
            'Формат:',
            '1) 1–2 речення загального огляду;',
            '2) маркований список: дата — тема — головний висновок;',
            'Не вигадуй фактів поза наданим текстом.',
            'Максимум 1200 символів.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `Ось збережені зустрічі:\n\n${catalog}`,
        },
      ],
    });

    const overview = completion.choices?.[0]?.message?.content?.trim() || null;
    return { meetings, overview };
  } catch (error) {
    console.warn('historyAgent overview failed:', error.message);
    return { meetings, overview: null };
  }
}

module.exports = {
  runHistoryAgent,
};
