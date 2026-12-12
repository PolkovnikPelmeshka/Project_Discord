/**
 * Відкриті картки Trello для Discord-користувача (/mytasks).
 *
 * Алгоритм:
 *  1) prepareTrelloContext → дошка + members;
 *  2) зібрати ніки викликача (displayName / username / globalName);
 *  3) знайти відповідного Trello-member;
 *  4) GET /members/{id}/cards?filter=open на цій дошці.
 */

const { prepareTrelloContext } = require('./trelloTasks');

/**
 * Зіставляє Discord-юзера з учасником дошки Trello і тягне відкриті картки.
 */
async function fetchMyOpenTrelloCards({
  apiKey,
  token,
  apiBase = 'https://api.trello.com/1',
  boardId,
  listId,
  discordUser,
  guildMember = null,
}) {
  const ctx = await prepareTrelloContext({
    apiKey,
    token,
    apiBase,
    boardId,
    listId,
  });

  const nameCandidates = collectDiscordNames(discordUser, guildMember);
  const trelloMember = matchTrelloMemberByNames(nameCandidates, ctx.members);

  if (!trelloMember) {
    return {
      matched: false,
      boardName: ctx.boardName,
      triedNames: nameCandidates,
      cards: [],
      member: null,
    };
  }

  const cards = await fetchMemberOpenCards(ctx.apiBase, ctx.auth, trelloMember.id, ctx.boardId);
  const lists = await fetchBoardLists(ctx.apiBase, ctx.auth, ctx.boardId);
  const listById = new Map(lists.map((list) => [list.id, list.name]));

  const onBoard = cards.filter((card) => !card.idBoard || card.idBoard === ctx.boardId);

  const normalized = onBoard
    .map((card) => ({
      id: card.id,
      name: card.name,
      desc: card.desc || '',
      due: card.due || null,
      dueComplete: Boolean(card.dueComplete),
      url: card.shortUrl || card.url,
      listName: listById.get(card.idList) || '—',
      labels: (card.labels || []).map((label) => label.name || label.color).filter(Boolean),
    }))
    .sort((a, b) => {
      if (a.due && b.due) return new Date(a.due) - new Date(b.due);
      if (a.due) return -1;
      if (b.due) return 1;
      return a.name.localeCompare(b.name, 'uk');
    });

  return {
    matched: true,
    boardName: ctx.boardName,
    member: {
      id: trelloMember.id,
      fullName: trelloMember.fullName,
      username: trelloMember.username,
    },
    triedNames: nameCandidates,
    cards: normalized,
  };
}

function collectDiscordNames(discordUser, guildMember) {
  const names = [
    guildMember?.displayName,
    guildMember?.nickname,
    discordUser?.globalName,
    discordUser?.username,
    discordUser?.tag,
  ]
    .filter(Boolean)
    .map((value) => String(value).trim())
    .filter(Boolean);

  // Унікальні, порядок збережений.
  return [...new Set(names)];
}

function matchTrelloMemberByNames(names, members) {
  if (!names?.length || !members?.length) return null;

  const normalizedMembers = members.map((member) => ({
    member,
    full: normalize(member.fullName),
    user: normalize(member.username),
    compactFull: compact(member.fullName),
    compactUser: compact(member.username),
  }));

  for (const name of names) {
    const needle = normalize(name);
    const compactNeedle = compact(name);
    if (!needle) continue;

    const exact = normalizedMembers.find(
      (row) => row.full === needle || row.user === needle || row.compactFull === compactNeedle || row.compactUser === compactNeedle,
    );
    if (exact) return exact.member;
  }

  for (const name of names) {
    const needle = normalize(name);
    const compactNeedle = compact(name);
    if (!needle) continue;

    const fuzzy = normalizedMembers.find((row) => {
      return (
        row.full.includes(needle) ||
        needle.includes(row.full) ||
        row.user.includes(needle) ||
        needle.includes(row.user) ||
        row.compactFull.includes(compactNeedle) ||
        compactNeedle.includes(row.compactFull) ||
        row.compactUser.includes(compactNeedle) ||
        compactNeedle.includes(row.compactUser)
      );
    });
    if (fuzzy) return fuzzy.member;
  }

  return null;
}

async function fetchMemberOpenCards(apiBase, auth, memberId, boardId) {
  const params = new URLSearchParams({
    ...auth,
    filter: 'open',
    fields: 'name,desc,due,dueComplete,shortUrl,url,idList,idBoard,labels',
  });
  if (boardId) params.set('idBoards', boardId);

  const response = await fetch(
    `${apiBase}/members/${memberId}/cards?${params.toString()}`,
    { headers: { Accept: 'application/json' } },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Trello member cards failed (${response.status}): ${body.slice(0, 300)}`);
  }

  return response.json();
}

async function fetchBoardLists(apiBase, auth, boardId) {
  const params = new URLSearchParams({
    ...auth,
    filter: 'open',
    fields: 'name',
  });
  const response = await fetch(
    `${apiBase}/boards/${boardId}/lists?${params.toString()}`,
    { headers: { Accept: 'application/json' } },
  );
  if (!response.ok) {
    return [];
  }
  return response.json();
}

function normalize(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function compact(value) {
  return normalize(value).replace(/[_\-.\s]/g, '');
}

module.exports = {
  fetchMyOpenTrelloCards,
  collectDiscordNames,
  matchTrelloMemberByNames,
};
