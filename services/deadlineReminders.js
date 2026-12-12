/**
 * Нагадування в DM за день до дедлайну картки Trello.
 *
 * Scheduler раз на ~30 хв перевіряє локальний час; у заданий hour
 * один раз на добу:
 *   1) тягне відкриті картки з дошки;
 *   2) лишає ті, у яких due = «сьогодні + daysBefore»;
 *   3) матчить idMembers → Discord-учасників серверів бота;
 *   4) шле DM (з дедупом у data/deadline-reminders.json).
 */

const fs = require('fs');
const path = require('path');
const { EmbedBuilder } = require('discord.js');
const { prepareTrelloContext } = require('./trelloTasks');
const {
  collectDiscordNames,
  matchTrelloMemberByNames,
} = require('./trelloMyTasks');

const DEFAULT_HOUR = 9; // місцева година запуску щоденної перевірки
const CHECK_EVERY_MS = 30 * 60 * 1000; // перевірка двічі на годину

/**
 * Запускає періодичну перевірку дедлайнів.
 */
function startDeadlineReminderScheduler({
  client,
  trelloConfig,
  statePath,
  hour = Number(process.env.DEADLINE_REMINDER_HOUR || DEFAULT_HOUR),
  daysBefore = Number(process.env.DEADLINE_REMINDER_DAYS_BEFORE || 1),
}) {
  if (!trelloConfig?.apiKey || !trelloConfig?.token) {
    console.warn('Deadline reminders disabled: Trello credentials missing');
    return { stop() {} };
  }

  let running = false;
  let lastRunDayKey = null;

  const tick = async () => {
    const now = new Date();
    const dayKey = localDayKey(now);
    if (now.getHours() !== hour) return;
    if (lastRunDayKey === dayKey) return;
    if (running) return;

    running = true;
    try {
      const result = await runDeadlineReminders({
        client,
        trelloConfig,
        statePath,
        now,
        daysBefore,
      });
      lastRunDayKey = dayKey;
      console.log(
        `Deadline reminders: sent=${result.sent}, skipped=${result.skipped}, unmatched=${result.unmatched}, errors=${result.errors}`,
      );
    } catch (error) {
      console.error('Deadline reminders failed:', error);
    } finally {
      running = false;
    }
  };

  // Невелика затримка після старту, потім інтервал.
  const startupTimer = setTimeout(() => {
    void tick();
  }, 15_000);
  const interval = setInterval(() => {
    void tick();
  }, CHECK_EVERY_MS);

  console.log(
    `Deadline reminders scheduled: every day at ${hour}:00 (local), ${daysBefore} day(s) before due`,
  );

  return {
    stop() {
      clearTimeout(startupTimer);
      clearInterval(interval);
    },
  };
}

/**
 * Один прохід: знайти картки з дедлайном «завтра» і надіслати DM.
 */
async function runDeadlineReminders({
  client,
  trelloConfig,
  statePath,
  now = new Date(),
  daysBefore = 1,
}) {
  const state = loadState(statePath);
  const ctx = await prepareTrelloContext(trelloConfig);
  const cards = await fetchBoardOpenCardsWithDue(ctx.apiBase, ctx.auth, ctx.boardId);
  const targetDay = localDayKey(addLocalDays(startOfLocalDay(now), daysBefore));

  const dueTomorrow = cards.filter((card) => {
    if (!card.due || card.dueComplete) return false;
    return localDayKey(new Date(card.due)) === targetDay;
  });

  const memberById = new Map(ctx.members.map((m) => [m.id, m]));
  const discordIndex = await buildDiscordMemberIndex(client);

  let sent = 0;
  let skipped = 0;
  let unmatched = 0;
  let errors = 0;

  for (const card of dueTomorrow) {
    const memberIds = card.idMembers || [];
    if (!memberIds.length) {
      skipped += 1;
      continue;
    }

    for (const memberId of memberIds) {
      const trelloMember = memberById.get(memberId);
      if (!trelloMember) {
        unmatched += 1;
        continue;
      }

      const discordMember = findDiscordMemberForTrello(trelloMember, discordIndex);
      if (!discordMember) {
        unmatched += 1;
        console.warn(
          `Deadline reminder: no Discord match for Trello ${trelloMember.fullName || trelloMember.username}`,
        );
        continue;
      }

      const dueKey = String(card.due).slice(0, 10);
      const dedupeKey = `${card.id}:${dueKey}:${discordMember.id}`;
      if (state.sent?.[dedupeKey]) {
        skipped += 1;
        continue;
      }

      try {
        const embed = buildReminderEmbed(card, {
          boardName: ctx.boardName,
          daysBefore,
          dueDate: dueKey,
        });
        await discordMember.send({
          content: `⏰ Нагадування: дедлайн завдання вже **завтра** (${formatUkDate(dueKey)}).`,
          embeds: [embed],
        });

        state.sent[dedupeKey] = new Date().toISOString();
        sent += 1;
      } catch (error) {
        errors += 1;
        console.warn(
          `Deadline reminder DM failed for ${discordMember.user?.username}:`,
          error.message,
        );
      }
    }
  }

  pruneOldState(state, now);
  saveState(statePath, state);

  return { sent, skipped, unmatched, errors, checked: dueTomorrow.length };
}

function buildReminderEmbed(card, { boardName, daysBefore, dueDate }) {
  return new EmbedBuilder()
    .setColor(0xf0b232)
    .setTitle('⏰ Дедлайн завтра')
    .setDescription(
      [
        `**${card.name || 'Задача'}**`,
        boardName ? `🗂 Дошка: **${boardName}**` : null,
        `📅 Дедлайн: **${formatUkDate(dueDate)}** (через ${daysBefore} д.)`,
        card.shortUrl || card.url ? `🔗 [відкрити в Trello](${card.shortUrl || card.url})` : null,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .setTimestamp();
}

async function fetchBoardOpenCardsWithDue(apiBase, auth, boardId) {
  const params = new URLSearchParams({
    ...auth,
    filter: 'open',
    fields: 'name,due,dueComplete,shortUrl,url,idMembers',
  });
  const response = await fetch(
    `${apiBase}/boards/${boardId}/cards?${params.toString()}`,
    { headers: { Accept: 'application/json' } },
  );
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Trello board cards failed (${response.status}): ${body.slice(0, 300)}`);
  }
  return response.json();
}

async function buildDiscordMemberIndex(client) {
  const index = [];
  for (const guild of client.guilds.cache.values()) {
    try {
      if (guild.members.cache.size < (guild.memberCount || 0)) {
        await guild.members.fetch();
      }
    } catch (error) {
      console.warn(`Could not fetch members for ${guild.name}:`, error.message);
    }

    for (const member of guild.members.cache.values()) {
      if (member.user.bot) continue;
      index.push({
        member,
        names: collectDiscordNames(member.user, member),
      });
    }
  }
  return index;
}

function findDiscordMemberForTrello(trelloMember, discordIndex) {
  const trelloAsList = [trelloMember];
  for (const row of discordIndex) {
    const matched = matchTrelloMemberByNames(row.names, trelloAsList);
    if (matched) return row.member;
  }
  return null;
}

function loadState(statePath) {
  try {
    if (fs.existsSync(statePath)) {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return { sent: raw.sent && typeof raw.sent === 'object' ? raw.sent : {} };
    }
  } catch (error) {
    console.warn('Could not read reminder state:', error.message);
  }
  return { sent: {} };
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
}

function pruneOldState(state, now) {
  const cutoff = addLocalDays(startOfLocalDay(now), -14).getTime();
  for (const [key, iso] of Object.entries(state.sent || {})) {
    const ts = Date.parse(iso);
    if (!Number.isNaN(ts) && ts < cutoff) delete state.sent[key];
  }
}

function startOfLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addLocalDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function localDayKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatUkDate(ymd) {
  const m = String(ymd).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return ymd;
  return `${Number(m[3])}.${m[2]}.${m[1]}`;
}

module.exports = {
  startDeadlineReminderScheduler,
  runDeadlineReminders,
};
