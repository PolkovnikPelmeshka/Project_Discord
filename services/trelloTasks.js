/**
 * Завантаження JSON-задач у Trello після розмови.
 * Для кожної задачі створюється картка з описом, дедлайном, міткою і відповідальним.
 */

const { resolveDeadline } = require('./deadlineResolve');

const COVER_COLORS = [
  'blue',
  'green',
  'orange',
  'purple',
  'red',
  'yellow',
  'sky',
  'lime',
  'pink',
  'black',
];

async function uploadTasksToTrello(tasks, options) {
  const {
    apiKey,
    token,
    apiBase = 'https://api.trello.com/1',
    boardId: configuredBoardId,
    listId: configuredListId,
    listName = process.env.TRELLO_LIST_NAME || '',
  } = options;

  if (!apiKey || !token) {
    throw new Error('TRELLO_API_KEY / TRELLO_TOKEN відсутні');
  }

  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { created: [], skipped: true, reason: 'Немає задач для завантаження' };
  }

  const auth = { key: apiKey, token };
  const { boardId, listId, boardName, listName: resolvedListName } =
    await resolveBoardAndList({
      apiBase,
      auth,
      boardId: configuredBoardId,
      listId: configuredListId,
      listName,
    });

  const members = await fetchBoardMembers(apiBase, auth, boardId);
  const labels = await ensureFollowUpLabels(apiBase, auth, boardId);
  const created = [];

  for (const [index, task] of tasks.entries()) {
    const title = buildCardTitle(task);
    const description = buildCardDescription(task);
    const due = resolveDueDate(task.дедлайн_iso || task.дедлайн);
    const memberId = matchMemberId(task.відповідальний, members);
    const labelId = pickLabelId(task, labels, index);
    const coverColor = COVER_COLORS[index % COVER_COLORS.length];

    const card = await createTrelloCard(apiBase, auth, {
      idList: listId,
      name: title,
      desc: description,
      due,
      idMembers: memberId ? [memberId] : [],
      idLabels: labelId ? [labelId] : [],
    });

    await setCardCover(apiBase, auth, card.id, coverColor).catch(() => null);

    created.push({
      title: task.заголовок || title,
      assignee: task.відповідальний || null,
      memberMatched: Boolean(memberId),
      due: due || null,
      url: card.shortUrl || card.url,
      id: card.id,
      coverColor,
    });
  }

  return {
    created,
    skipped: false,
    boardId,
    boardName,
    listId,
    listName: resolvedListName,
  };
}

function buildCardTitle(task) {
  const base = (task.заголовок || 'Задача без назви').trim();
  if (/^[\u{1F300}-\u{1FAFF}]/u.test(base)) return base.slice(0, 16384);
  return `🎯 ${base}`.slice(0, 16384);
}

function buildCardDescription(task) {
  const assignee = task.відповідальний || 'не вказано';
  const due = task.дедлайн || 'не вказано';
  const body = (task.зміст || '').trim() || '—';

  return [
    '### 📋 Follow-up задача',
    '',
    '#### 📄 Зміст',
    body,
    '',
    '---',
    '',
    `👤 **Відповідальний:** ${assignee}`,
    `⏰ **Дедлайн:** ${due}`,
    '',
    '_Створено FollowUp Bot_',
  ].join('\n');
}

async function ensureFollowUpLabels(apiBase, auth, boardId) {
  const existing = await trelloGet(apiBase, `/boards/${boardId}/labels`, auth, {
    fields: 'name,color',
  });

  const wanted = [
    { name: 'Follow-up', color: 'blue' },
    { name: '🔥 Терміново', color: 'red' },
    { name: '👤 Призначено', color: 'green' },
    { name: '📅 З дедлайном', color: 'orange' },
  ];

  const byName = new Map(
    existing.map((label) => [String(label.name || '').trim().toLowerCase(), label]),
  );

  const resolved = [];
  for (const item of wanted) {
    const key = item.name.toLowerCase();
    let label = byName.get(key);
    if (!label) {
      label = await createBoardLabel(apiBase, auth, boardId, item.name, item.color);
      byName.set(key, label);
    }
    resolved.push(label);
  }

  return resolved;
}

async function createBoardLabel(apiBase, auth, boardId, name, color) {
  const params = new URLSearchParams({
    ...auth,
    name,
    color: color || 'blue',
  });
  const response = await fetch(`${apiBase}/boards/${boardId}/labels?${params.toString()}`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Trello create label failed (${response.status}): ${body.slice(0, 300)}`);
  }
  return response.json();
}

function pickLabelId(task, labels, index) {
  if (!labels?.length) return null;

  const byName = (needle) =>
    labels.find((label) => String(label.name || '').toLowerCase().includes(needle));

  const hasDue = Boolean(task.дедлайн || task.дедлайн_iso);
  const hasAssignee = Boolean(task.відповідальний);
  const urgent =
    /термін|urgent|asap|сьогодні|завтра/i.test(String(task.дедлайн || '')) ||
    /термін|urgent|asap/i.test(String(task.заголовок || ''));

  if (urgent && byName('терміново')) return byName('терміново').id;
  if (hasDue && byName('дедлайн')) return byName('дедлайн').id;
  if (hasAssignee && byName('призначено')) return byName('призначено').id;
  return labels[index % labels.length]?.id || labels[0]?.id || null;
}

async function resolveBoardAndList({ apiBase, auth, boardId, listId, listName }) {
  if (listId) {
    const list = await trelloGet(apiBase, `/lists/${listId}`, auth, {
      fields: 'name,idBoard',
    });
    const board = await trelloGet(apiBase, `/boards/${list.idBoard}`, auth, {
      fields: 'name',
    });
    return {
      boardId: list.idBoard,
      listId: list.id,
      boardName: board.name,
      listName: list.name,
    };
  }

  let resolvedBoardId = boardId;
  let boardName = null;

  if (!resolvedBoardId) {
    const boards = await trelloGet(apiBase, '/members/me/boards', auth, {
      filter: 'open',
      fields: 'name',
    });
    if (!boards.length) throw new Error('Немає відкритих дошок Trello');
    resolvedBoardId = boards[0].id;
    boardName = boards[0].name;
  } else {
    const board = await trelloGet(apiBase, `/boards/${resolvedBoardId}`, auth, {
      fields: 'name',
    });
    resolvedBoardId = board.id || resolvedBoardId;
    boardName = board.name;
  }

  const lists = await trelloGet(apiBase, `/boards/${resolvedBoardId}/lists`, auth, {
    filter: 'open',
    fields: 'name',
  });
  if (!lists.length) {
    throw new Error(`На дошці "${boardName}" немає відкритих списків`);
  }

  let list = null;
  if (listName) {
    const wanted = listName.trim().toLowerCase();
    list = lists.find((item) => item.name.trim().toLowerCase() === wanted);
  }
  if (!list) list = lists[0];

  return {
    boardId: resolvedBoardId,
    listId: list.id,
    boardName,
    listName: list.name,
  };
}

async function fetchBoardMembers(apiBase, auth, boardId) {
  return trelloGet(apiBase, `/boards/${boardId}/members`, auth, {
    fields: 'fullName,username',
  });
}

function matchMemberId(assigneeName, members) {
  if (!assigneeName || !members?.length) return null;
  const needle = normalizePersonName(assigneeName);
  if (!needle) return null;

  let found = members.find((member) => {
    const full = normalizePersonName(member.fullName);
    const user = normalizePersonName(member.username);
    return full === needle || user === needle;
  });

  if (!found) {
    found = members.find((member) => {
      const full = normalizePersonName(member.fullName);
      const user = normalizePersonName(member.username);
      return (
        full.includes(needle) ||
        needle.includes(full) ||
        user.includes(needle) ||
        needle.includes(user)
      );
    });
  }

  return found?.id || null;
}

function normalizePersonName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function resolveDueDate(value) {
  const resolved = resolveDeadline(value);
  if (!resolved?.iso) return null;
  // Полудень UTC, щоб Trello не зсунув день назад для EU.
  return `${resolved.iso}T12:00:00.000Z`;
}

async function createTrelloCard(
  apiBase,
  auth,
  { idList, name, desc, due, idMembers, idLabels },
) {
  const params = new URLSearchParams({
    ...auth,
    idList,
    name,
    desc: desc || '',
    pos: 'bottom',
  });
  if (due) params.set('due', due);
  if (idMembers?.length) params.set('idMembers', idMembers.join(','));
  if (idLabels?.length) params.set('idLabels', idLabels.join(','));

  const response = await fetch(`${apiBase}/cards?${params.toString()}`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Trello create card failed (${response.status}): ${body.slice(0, 300)}`);
  }

  return response.json();
}

async function setCardCover(apiBase, auth, cardId, color) {
  if (!cardId || !color) return null;

  const response = await fetch(
    `${apiBase}/cards/${cardId}?${new URLSearchParams(auth)}`,
    {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        cover: { color, size: 'normal', brightness: 'dark' },
      }),
    },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Trello cover failed (${response.status}): ${body.slice(0, 200)}`);
  }

  return response.json();
}

async function trelloGet(apiBase, path, auth, query = {}) {
  const params = new URLSearchParams({ ...auth, ...query });
  const response = await fetch(`${apiBase}${path}?${params.toString()}`, {
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Trello GET ${path} failed (${response.status}): ${body.slice(0, 300)}`);
  }

  return response.json();
}

function formatTrelloUploadForDiscord(result) {
  if (result.skipped) {
    return `📥 **Trello:** ${result.reason}`;
  }

  const lines = [
    `📥 **Trello:** створено карток ${result.created.length}`,
    `Дошка: **${result.boardName}** → список **${result.listName}**`,
    '',
  ];

  for (const item of result.created) {
    const member = item.memberMatched
      ? `👤 ${item.assignee}`
      : item.assignee
        ? `👤 ${item.assignee} (не знайдено на дошці)`
        : '👤 не призначено';
    const due = item.due ? ` | ⏰ ${item.due.slice(0, 10)}` : '';
    lines.push(`• [${item.title}](${item.url}) — ${member}${due}`);
  }

  return lines.join('\n');
}

/**
 * Готує контекст дошки/списку/учасників для одиночних tool-викликів агента.
 */
async function prepareTrelloContext(options) {
  const {
    apiKey,
    token,
    apiBase = 'https://api.trello.com/1',
    boardId: configuredBoardId,
    listId: configuredListId,
    listName = process.env.TRELLO_LIST_NAME || '',
  } = options;

  if (!apiKey || !token) {
    throw new Error('TRELLO_API_KEY / TRELLO_TOKEN відсутні');
  }

  const auth = { key: apiKey, token };
  const resolved = await resolveBoardAndList({
    apiBase,
    auth,
    boardId: configuredBoardId,
    listId: configuredListId,
    listName,
  });
  const members = await fetchBoardMembers(apiBase, auth, resolved.boardId);
  const labels = await ensureFollowUpLabels(apiBase, auth, resolved.boardId);

  return {
    apiBase,
    auth,
    ...resolved,
    members,
    labels,
    nextIndex: 0,
  };
}

/**
 * Створює одну картку (для function calling).
 */
async function createOneTrelloCard(ctx, taskLike) {
  const task = {
    заголовок: taskLike.title || taskLike.заголовок || 'Задача без назви',
    відповідальний: taskLike.assignee || taskLike.відповідальний || null,
    дедлайн: taskLike.due || taskLike.дедлайн || null,
    дедлайн_iso: taskLike.due_iso || taskLike.дедлайн_iso || null,
    зміст: taskLike.description || taskLike.зміст || '',
  };

  const index = ctx.nextIndex || 0;
  ctx.nextIndex = index + 1;

  const title = buildCardTitle(task);
  const description = buildCardDescription(task);
  const due = resolveDueDate(task.дедлайн_iso || task.дедлайн);
  const memberId = matchMemberId(task.відповідальний, ctx.members);
  const labelId = pickLabelId(task, ctx.labels, index);
  const coverColor = COVER_COLORS[index % COVER_COLORS.length];

  const card = await createTrelloCard(ctx.apiBase, ctx.auth, {
    idList: ctx.listId,
    name: title,
    desc: description,
    due,
    idMembers: memberId ? [memberId] : [],
    idLabels: labelId ? [labelId] : [],
  });

  await setCardCover(ctx.apiBase, ctx.auth, card.id, coverColor).catch(() => null);

  return {
    ok: true,
    title: task.заголовок,
    assignee: task.відповідальний,
    memberMatched: Boolean(memberId),
    due: due || null,
    url: card.shortUrl || card.url,
    id: card.id,
    boardName: ctx.boardName,
    listName: ctx.listName,
    coverColor,
  };
}

module.exports = {
  uploadTasksToTrello,
  formatTrelloUploadForDiscord,
  buildCardDescription,
  buildCardTitle,
  prepareTrelloContext,
  createOneTrelloCard,
};
