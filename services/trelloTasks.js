/**
 * Завантаження JSON-задач у Trello після розмови.
 * Для кожної задачі створюється картка з описом, дедлайном і відповідальним.
 */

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
  const created = [];

  for (const task of tasks) {
    const title = task.заголовок || 'Задача без назви';
    const description = buildCardDescription(task);
    const due = resolveDueDate(task.дедлайн_iso || task.дедлайн);
    const memberId = matchMemberId(task.відповідальний, members);

    const card = await createTrelloCard(apiBase, auth, {
      idList: listId,
      name: title,
      desc: description,
      due,
      idMembers: memberId ? [memberId] : [],
    });

    created.push({
      title,
      assignee: task.відповідальний || null,
      memberMatched: Boolean(memberId),
      due: due || null,
      url: card.shortUrl || card.url,
      id: card.id,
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

function buildCardDescription(task) {
  const lines = [];
  if (task.зміст) lines.push(task.зміст);
  lines.push('');
  lines.push(`Відповідальний: ${task.відповідальний || 'не вказано'}`);
  lines.push(`Дедлайн: ${task.дедлайн || 'не вказано'}`);
  return lines.join('\n').trim();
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
  if (!value) return null;
  const text = String(value).trim();
  if (!text) return null;

  // "15 грудня 2026" / "15 декабря 2026"
  const uk = text.match(
    /(\d{1,2})\s+(січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня)\s+(\d{4})/i,
  );
  if (uk) {
    const months = {
      січня: 0,
      лютого: 1,
      березня: 2,
      квітня: 3,
      травня: 4,
      червня: 5,
      липня: 6,
      серпня: 7,
      вересня: 8,
      жовтня: 9,
      листопада: 10,
      грудня: 11,
    };
    const day = Number(uk[1]);
    const month = months[uk[2].toLowerCase()];
    const year = Number(uk[3]);
    if (month !== undefined) {
      return new Date(Date.UTC(year, month, day, 12, 0, 0)).toISOString();
    }
  }

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const date = new Date(text);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }

  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  return null;
}

async function createTrelloCard(apiBase, auth, { idList, name, desc, due, idMembers }) {
  const params = new URLSearchParams({
    ...auth,
    idList,
    name,
    desc: desc || '',
    pos: 'bottom',
  });
  if (due) params.set('due', due);
  if (idMembers?.length) params.set('idMembers', idMembers.join(','));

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

module.exports = {
  uploadTasksToTrello,
  formatTrelloUploadForDiscord,
};
