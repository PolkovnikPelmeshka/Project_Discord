/**
 * Підтвердження перед діями агента.
 *
 * Показує кнопки «Підтвердити» / «Скасувати» і блокує awaitMessageComponent
 * до кліку або таймауту. Лише після «Підтвердити» стартує
 * followUpOrchestrator (function calling → Trello + DM).
 *
 * requesterId != null → кнопки може натиснути лише цей користувач.
 */

const crypto = require('crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
} = require('discord.js');
const {
  buildTasksEmbed,
  buildTrelloErrorEmbed,
  buildOrchestratorEmbed,
} = require('./discordEmbeds');
const { formatDmNotifyForDiscord } = require('./taskDmNotify');
const { runFollowUpOrchestrator } = require('../agents/followUpOrchestrator');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Показує задачі з кнопками і чекає рішення.
 * Після «Підтвердити» запускає агента з інструментами Trello/DM.
 */
async function confirmAndPushTasksToTrello({
  channel,
  tasks,
  guild,
  transcriptPath = null,
  preferredMembers = [],
  requesterId = null,
  trelloConfig,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  includeTasksEmbed = true,
  openai = null,
  model = null,
  summary = '',
}) {
  if (!channel?.send) {
    return { status: 'error', error: 'Немає каналу для підтвердження Trello' };
  }
  if (!Array.isArray(tasks) || !tasks.length) {
    return { status: 'skipped', error: 'Немає задач' };
  }
  if (!trelloConfig?.apiKey || !trelloConfig?.token) {
    return { status: 'error', error: 'Trello не налаштовано' };
  }
  if (!openai || !model) {
    return { status: 'error', error: 'OpenAI не налаштовано для оркестратора' };
  }

  const requestId = crypto.randomUUID().slice(0, 8);
  const confirmId = `trello-ok:${requestId}`;
  const cancelId = `trello-no:${requestId}`;

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(confirmId)
      .setLabel('Підтвердити')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(cancelId)
      .setLabel('Скасувати')
      .setEmoji('❌')
      .setStyle(ButtonStyle.Danger),
  );

  const promptPayload = {
    content: [
      '🤖 **Запустити агента Follow-up?**',
      `Він сам через інструменти створить картки в Trello і надішле DM (${tasks.length} задач).`,
      requesterId
        ? `Підтвердити може <@${requesterId}> (таймаут ${Math.round(timeoutMs / 60000)} хв).`
        : `Натисни кнопку протягом ${Math.round(timeoutMs / 60000)} хв.`,
    ].join('\n'),
    components: [row],
  };
  if (includeTasksEmbed) {
    promptPayload.embeds = [
      buildTasksEmbed(tasks, {
        title: '🎯 Задачі → агент (очікує підтвердження)',
      }),
    ];
  }

  const prompt = await channel.send(promptPayload);

  let decision;
  try {
    decision = await prompt.awaitMessageComponent({
      componentType: ComponentType.Button,
      time: timeoutMs,
      filter: (interaction) => {
        if (interaction.customId !== confirmId && interaction.customId !== cancelId) {
          return false;
        }
        if (requesterId && interaction.user.id !== requesterId) {
          interaction
            .reply({
              content: 'Підтвердити/скасувати може лише той, хто запустив follow-up.',
              ephemeral: true,
            })
            .catch(() => {});
          return false;
        }
        return true;
      },
    });
  } catch {
    await prompt
      .edit({
        content: '⌛ Час підтвердження вийшов — агент **не** запускався.',
        components: [],
      })
      .catch(() => {});
    return { status: 'timeout' };
  }

  const confirmed = decision.customId === confirmId;

  if (!confirmed) {
    await decision.update({
      content: `❌ <@${decision.user.id}> скасував запуск агента.`,
      components: [],
    });
    return { status: 'cancelled', userId: decision.user.id };
  }

  await decision.update({
    content: `✅ <@${decision.user.id}> підтвердив. Агент викликає інструменти (Trello / DM)...`,
    components: [],
  });

  try {
    const orchestratorResult = await runFollowUpOrchestrator({
      openai,
      model,
      summary,
      tasks,
      guild,
      transcriptPath,
      preferredMembers,
      trelloConfig,
    });

    await channel.send({
      embeds: [buildOrchestratorEmbed(orchestratorResult)],
    });

    const dmReport = formatDmNotifyForDiscord(orchestratorResult.dmResult);
    if (dmReport) await channel.send(dmReport);

    await prompt
      .edit({
        content:
          `✅ Агент завершив роботу: карток ${orchestratorResult.createdCards.length},` +
          ` DM ${orchestratorResult.sentDms.length}.`,
        components: [],
      })
      .catch(() => {});

    return {
      status: 'confirmed',
      userId: decision.user.id,
      trelloResult: orchestratorResult.trelloResult,
      dmResult: orchestratorResult.dmResult,
      dmError: null,
      orchestratorResult,
    };
  } catch (error) {
    const message = error.message || 'невідома помилка';
    await channel.send({
      embeds: [buildTrelloErrorEmbed(message)],
    });
    await prompt
      .edit({
        content: `⚠️ Підтверджено, але агент впав: ${message}`,
        components: [],
      })
      .catch(() => {});
    return { status: 'error', error: message, userId: decision.user.id };
  }
}

module.exports = {
  confirmAndPushTasksToTrello,
  DEFAULT_TIMEOUT_MS,
};
