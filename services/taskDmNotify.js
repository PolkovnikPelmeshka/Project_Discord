/**
 * Після пушу в Trello — особисті DM кожному відповідальному зі своїми задачами.
 */

const fs = require('fs');
const path = require('path');
const { AttachmentBuilder } = require('discord.js');
const { buildPersonalTasksEmbed } = require('./discordEmbeds');

/**
 * Групує створені картки за відповідальним і шле DM у Discord.
 *
 * @returns {{
 *   sent: Array<{assignee: string, userId: string, tasks: number}>,
 *   unmatched: string[],
 *   failed: Array<{assignee: string, reason: string}>,
 *   transcriptAttached: boolean,
 * }}
 */
async function notifyAssigneesByDm({
  guild,
  tasks,
  trelloCreated,
  boardName,
  listName,
  preferredMembers = [],
  transcriptPath = null,
}) {
  const result = {
    sent: [],
    unmatched: [],
    failed: [],
    transcriptAttached: false,
  };

  if (!guild?.members) {
    return result;
  }

  const personalTasks = mergeTasksWithCards(tasks, trelloCreated);
  const byAssignee = groupByAssignee(personalTasks);

  if (!byAssignee.size) {
    return result;
  }

  const members = await fetchGuildMembers(guild);
  const preferred = await resolvePreferredMembers(guild, preferredMembers);
  const canAttachTranscript =
    Boolean(transcriptPath) && fs.existsSync(transcriptPath);

  for (const [assignee, items] of byAssignee.entries()) {
    const member =
      matchDiscordMember(assignee, preferred) ||
      matchDiscordMember(assignee, members);
    if (!member) {
      result.unmatched.push(assignee);
      continue;
    }

    try {
      const embed = buildPersonalTasksEmbed(items, {
        assigneeName: member.displayName || assignee,
        boardName,
        listName,
        hasTranscript: canAttachTranscript,
      });

      const payload = { embeds: [embed] };
      if (canAttachTranscript) {
        payload.files = [
          new AttachmentBuilder(transcriptPath, {
            name: path.basename(transcriptPath) || 'transcript.txt',
            description: 'Повний транскрипт розмови',
          }),
        ];
        result.transcriptAttached = true;
      }

      await member.send(payload);
      result.sent.push({
        assignee,
        userId: member.id,
        displayName: member.displayName,
        tasks: items.length,
        transcriptAttached: canAttachTranscript,
      });
    } catch (error) {
      result.failed.push({
        assignee,
        userId: member.id,
        reason: error.message || 'не вдалося надіслати DM',
      });
    }
  }

  return result;
}

/**
 * preferredMembers: [{ userId, name? }] — наприклад спікери з voice-запису.
 */
async function resolvePreferredMembers(guild, preferredMembers) {
  const resolved = [];
  for (const item of preferredMembers || []) {
    if (!item?.userId) continue;
    try {
      const member =
        guild.members.cache.get(item.userId) ||
        (await guild.members.fetch(item.userId));
      if (member && !member.user.bot) resolved.push(member);
    } catch (error) {
      console.warn(`Preferred member ${item.userId} unavailable:`, error.message);
    }
  }
  return resolved;
}

function mergeTasksWithCards(tasks, created) {
  const list = Array.isArray(created) ? created : [];
  const source = Array.isArray(tasks) ? tasks : [];

  return list.map((card, index) => {
    const task = source[index] || {};
    return {
      title: task.заголовок || card.title || 'Задача без назви',
      зміст: task.зміст || '',
      дедлайн: task.дедлайн || (card.due ? card.due.slice(0, 10) : null),
      due: card.due || null,
      url: card.url || null,
      assignee: card.assignee || task.відповідальний || null,
    };
  });
}

function groupByAssignee(items) {
  const map = new Map();
  for (const item of items) {
    const key = String(item.assignee || '').trim();
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

async function fetchGuildMembers(guild) {
  try {
    if (guild.members.cache.size < (guild.memberCount || 0)) {
      await guild.members.fetch();
    }
  } catch (error) {
    console.warn('Could not fetch all guild members for DM match:', error.message);
  }
  return [...guild.members.cache.values()].filter((member) => !member.user.bot);
}

function matchDiscordMember(assigneeName, members) {
  const needle = normalizePersonName(assigneeName);
  if (!needle || !members.length) return null;

  const scored = members
    .map((member) => {
      const names = [
        member.displayName,
        member.user.globalName,
        member.user.username,
        member.nickname,
      ]
        .filter(Boolean)
        .map(normalizePersonName);

      let score = 0;
      for (const name of names) {
        if (!name) continue;
        if (name === needle) score = Math.max(score, 100);
        else if (name.replace(/[_\-.]/g, '') === needle.replace(/[_\-.]/g, '')) {
          score = Math.max(score, 90);
        } else if (name.includes(needle) || needle.includes(name)) {
          score = Math.max(score, 70);
        }
      }
      return { member, score };
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored[0]?.member || null;
}

function normalizePersonName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function formatDmNotifyForDiscord(dmResult) {
  if (!dmResult) return null;

  const lines = ['📬 **Особисті DM з задачами**'];

  if (dmResult.sent?.length) {
    lines.push(
      `Надіслано: ${dmResult.sent
        .map((item) => `<@${item.userId}> (${item.tasks})`)
        .join(', ')}`,
    );
    if (dmResult.transcriptAttached) {
      lines.push('📎 До кожного DM прикріплено повний транскрипт.');
    }
  } else {
    lines.push('Надіслано: нікому');
  }

  if (dmResult.unmatched?.length) {
    lines.push(`Не знайдено на сервері: ${dmResult.unmatched.join(', ')}`);
  }

  if (dmResult.failed?.length) {
    lines.push(
      `Не вдалося надіслати: ${dmResult.failed
        .map((item) => `${item.assignee} (${item.reason})`)
        .join('; ')}`,
    );
  }

  return lines.join('\n');
}

module.exports = {
  notifyAssigneesByDm,
  formatDmNotifyForDiscord,
  mergeTasksWithCards,
  matchDiscordMember,
  resolvePreferredMembers,
};
