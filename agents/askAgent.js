/**
 * Агент Q&A по змісту останньої зустрічі (/ask).
 *
 * Не шукає в інтернеті й не вигадує факти — лише summary + transcript
 * з recordings/ (див. services/lastMeeting.js).
 */

async function runAskAgent(question, meeting, { openai, model } = {}) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is missing — ask agent cannot run');
  }

  const q = String(question || '').trim();
  if (!q) {
    throw new Error('Порожнє питання');
  }

  const summary = String(meeting?.summary || '').trim();
  const transcript = String(meeting?.transcript || '').trim();
  if (!summary && !transcript) {
    throw new Error('Немає змісту зустрічі для відповіді');
  }

  const contextParts = [];
  if (summary) {
    contextParts.push(`## Follow-up / підсумок\n\n${summary}`);
  }
  if (transcript) {
    const clipped =
      transcript.length > 24_000
        ? `${transcript.slice(0, 24_000)}\n…[транскрипт обрізано]`
        : transcript;
    contextParts.push(`## Повний транскрипт\n\n${clipped}`);
  }

  const completion = await openai.chat.completions.create({
    model,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content: [
          'Ти асистент по follow-up зустрічі.',
          'Відповідай українською, коротко і по суті.',
          'Використовуй ЛИШЕ наданий зміст зустрічі (підсумок і транскрипт).',
          'Не вигадуй фактів. Якщо в тексті немає відповіді — чесно скажи, що цього не обговорювали.',
          'Якщо є рішення, відповідальні чи дедлайни — згадай їх явно.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          `Питання: ${q}`,
          '',
          'Зміст останньої зустрічі:',
          contextParts.join('\n\n'),
        ].join('\n'),
      },
    ],
  });

  const answer = completion.choices?.[0]?.message?.content?.trim();
  if (!answer) {
    throw new Error('Ask agent: модель повернула порожню відповідь');
  }

  return answer;
}

module.exports = {
  runAskAgent,
};
