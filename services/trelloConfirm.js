/**
 * Підтвердження перед створенням карток у Trello:
 * Discord-кнопки «Підтвердити» / «Скасувати».
 */

const crypto = require('crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
} = require('discord.js');
const { uploadTasksToTrello } = require('./trelloTasks');
const {
  buildTasksEmbed,
  buildTrelloUploadEmbed,
  buildTrelloErrorEmbed,
} = require('./discordEmbeds');
const {
  notifyAssigneesByDm,
  formatDmNotifyForDiscord,
} = require('./taskDmNotify');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Показує задачі з кнопками і чекає рішення.
 * Після «Підтвердити» створює картки і шле DM.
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
      '📥 **Створити ці задачі в Trello?**',
      `Задач: **${tasks.length}**`,
      requesterId
        ? `Підтвердити може <@${requesterId}> (таймаут ${Math.round(timeoutMs / 60000)} хв).`
        : `Натисни кнопку протягом ${Math.round(timeoutMs / 60000)} хв.`,
    ].join('\n'),
    components: [row],
  };
  if (includeTasksEmbed) {
    promptPayload.embeds = [
      buildTasksEmbed(tasks, {
        title: '🎯 Задачі → Trello (очікує підтвердження)',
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
        content: '⌛ Час підтвердження вийшов — картки в Trello **не** створено.',
        components: [],
      })
      .catch(() => {});
    return { status: 'timeout' };
  }

  const confirmed = decision.customId === confirmId;

  if (!confirmed) {
    await decision.update({
      content: `❌ <@${decision.user.id}> скасував створення карток у Trello.`,
      components: [],
    });
    return { status: 'cancelled', userId: decision.user.id };
  }

  await decision.update({
    content: `✅ <@${decision.user.id}> підтвердив. Створюю картки в Trello...`,
    components: [],
  });

  try {
    const trelloResult = await uploadTasksToTrello(tasks, trelloConfig);

    await channel.send({
      embeds: [buildTrelloUploadEmbed(trelloResult)],
    });

    let dmResult = null;
    let dmError = null;
    try {
      dmResult = await notifyAssigneesByDm({
        guild,
        tasks,
        trelloCreated: trelloResult.created,
        boardName: trelloResult.boardName,
        listName: trelloResult.listName,
        preferredMembers,
        transcriptPath,
      });
      const dmReport = formatDmNotifyForDiscord(dmResult);
      if (dmReport) await channel.send(dmReport);
    } catch (error) {
      dmError = error.message || 'невідома помилка';
      await channel.send(`📬 **DM:** не вдалося надіслати особисті задачі — ${dmError}`);
    }

    await prompt
      .edit({
        content: `✅ Картки створено в Trello (${trelloResult.created?.length || 0}).`,
        components: [],
      })
      .catch(() => {});

    return {
      status: 'confirmed',
      userId: decision.user.id,
      trelloResult,
      dmResult,
      dmError,
    };
  } catch (error) {
    const message = error.message || 'невідома помилка';
    await channel.send({
      embeds: [buildTrelloErrorEmbed(message)],
    });
    await prompt
      .edit({
        content: `⚠️ Підтверджено, але Trello впав: ${message}`,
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
