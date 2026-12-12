/**
 * Нормалізація дедлайнів: «до п’ятниці», «завтра», «15 грудня» → конкретна дата.
 * Якщо рік не вказано — береться поточний.
 */

const MONTHS_UK = {
  січня: 0,
  січень: 0,
  лютого: 1,
  лютий: 1,
  березня: 2,
  березень: 2,
  квітня: 3,
  квітень: 3,
  травня: 4,
  травень: 4,
  червня: 5,
  червень: 5,
  липня: 6,
  липень: 6,
  серпня: 7,
  серпень: 7,
  вересня: 8,
  вересень: 8,
  жовтня: 9,
  жовтень: 9,
  листопада: 10,
  листопад: 10,
  грудня: 11,
  грудень: 11,
};

// Називний + поширені відмінки («до п’ятниці», «у понеділок»).
const WEEKDAYS_UK = {
  неділя: 0,
  неділі: 0,
  неділю: 0,
  понеділок: 1,
  понеділка: 1,
  вівторок: 2,
  вівторка: 2,
  середа: 3,
  середи: 3,
  середу: 3,
  четвер: 4,
  четверга: 4,
  "п'ятниця": 5,
  "п'ятниці": 5,
  "п'ятницю": 5,
  "п’ятниця": 5,
  "п’ятниці": 5,
  "п’ятницю": 5,
  пятниця: 5,
  пятниці: 5,
  пятницю: 5,
  субота: 6,
  суботи: 6,
  суботу: 6,
};

const MONTH_NAMES_UK = [
  'січня',
  'лютого',
  'березня',
  'квітня',
  'травня',
  'червня',
  'липня',
  'серпня',
  'вересня',
  'жовтня',
  'листопада',
  'грудня',
];

/**
 * @param {string|null|undefined} raw
 * @param {{ now?: Date }} [options]
 * @returns {{ display: string, iso: string } | null}
 */
function resolveDeadline(raw, options = {}) {
  const now = startOfLocalDay(options.now || new Date());
  const text = normalizeDeadlineText(raw);
  if (!text) return null;

  // Вже ISO.
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const date = parseYmd(text.slice(0, 10));
    return date ? formatResolved(date) : null;
  }

  // Для абсолютних дат прибираємо префікс «до/на/у/в».
  const absoluteText = text.replace(/^(до|на|у|в)\s+/i, '').trim();

  // ДД.ММ.РРРР або ДД/ММ/РРРР або ДД-ММ-РРРР
  const dotted = absoluteText.match(/^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/);
  if (dotted) {
    const day = Number(dotted[1]);
    const month = Number(dotted[2]) - 1;
    const year = dotted[3] ? normalizeYear(Number(dotted[3])) : now.getFullYear();
    const date = makeDate(year, month, day);
    return date ? formatResolved(date) : null;
  }

  // «15 грудня 2026» / «15 грудня»
  const ukDate = absoluteText.match(
    /^(\d{1,2})\s+(січня|січень|лютого|лютий|березня|березень|квітня|квітень|травня|травень|червня|червень|липня|липень|серпня|серпень|вересня|вересень|жовтня|жовтень|листопада|листопад|грудня|грудень)(?:\s+(\d{4}))?$/i,
  );
  if (ukDate) {
    const day = Number(ukDate[1]);
    const month = MONTHS_UK[ukDate[2].toLowerCase()];
    const year = ukDate[3] ? Number(ukDate[3]) : now.getFullYear();
    const date = makeDate(year, month, day);
    return date ? formatResolved(date) : null;
  }

  // Відносні короткі форми.
  if (/^(сьогодні|today)$/i.test(text)) return formatResolved(now);
  if (/^(завтра|tomorrow)$/i.test(text)) return formatResolved(addDays(now, 1));
  if (/^(післязавтра)$/i.test(text)) return formatResolved(addDays(now, 2));
  if (/^(вчора|yesterday)$/i.test(text)) return formatResolved(addDays(now, -1));

  // «через N днів/тижнів»
  const inDays = text.match(/^через\s+(\d+)\s+(день|дні|дня|днів)$/i);
  if (inDays) return formatResolved(addDays(now, Number(inDays[1])));

  const inWeeks = text.match(/^через\s+(\d+)\s+(тиждень|тижні|тижня|тижнів)$/i);
  if (inWeeks) return formatResolved(addDays(now, Number(inWeeks[1]) * 7));

  // «до кінця тижня» / «цього тижня» → найближча неділя (кінець тижня)
  if (/(до\s+кінця\s+тижня|цього\s+тижня|на\s+цьому\s+тижні)/i.test(text)) {
    return formatResolved(nextWeekday(now, 0, { allowToday: true }));
  }

  // «наступного тижня» → через 7 днів від сьогодні (або понеділок наступного)
  if (/наступн(ого|ий)\s+тижн/i.test(text)) {
    return formatResolved(addDays(now, 7));
  }

  // День тижня: «до п’ятниці», «у п’ятницю», «п’ятниця», «наступної п’ятниці»
  const weekday = matchWeekday(text);
  if (weekday !== null) {
    const wantNext = /наступн/i.test(text);
    const date = nextWeekday(now, weekday, {
      allowToday: true,
      forceNextWeek: wantNext,
    });
    return formatResolved(date);
  }

  // Fallback: Date.parse
  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) {
    return formatResolved(startOfLocalDay(new Date(parsed)));
  }

  return null;
}

/**
 * Повертає відображуваний дедлайн + iso.
 * Якщо розпарсити не вдалось — лишає оригінал у display, iso=null.
 */
function normalizeDeadlineFields(deadlineRaw, deadlineIsoRaw, options = {}) {
  const fromIso = resolveDeadline(deadlineIsoRaw, options);
  if (fromIso) {
    return { дедлайн: fromIso.display, дедлайн_iso: fromIso.iso };
  }

  const fromText = resolveDeadline(deadlineRaw, options);
  if (fromText) {
    return { дедлайн: fromText.display, дедлайн_iso: fromText.iso };
  }

  const original = normalizeNullable(deadlineRaw);
  return {
    дедлайн: original,
    дедлайн_iso: normalizeNullable(deadlineIsoRaw),
  };
}

function normalizeDeadlineText(value) {
  if (value === undefined || value === null) return '';
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[«»""]/g, '')
    .replace(/\.$/, '');
}

function matchWeekday(text) {
  // прибираємо службові слова, лишаємо назву дня
  let cleaned = text
    .replace(/^(до|на|у|в)\s+/i, '')
    .replace(/^(це|ця|цього|цієї|наступної|наступного|наступний)\s+/i, '')
    .replace(/^(до|на|у|в)\s+/i, '')
    .replace(/\s+(цього|наступного)?\s*тижня$/i, '')
    .trim();

  // Нормалізуємо апострофи, щоб «п'ятниця» і «п’ятниця» збігались.
  const haystack = normalizeApostrophe(`${text} ${cleaned}`);

  // Довші ключі першими («п'ятниці» раніше за коротші збіги).
  const entries = Object.entries(WEEKDAYS_UK).sort(
    (a, b) => b[0].length - a[0].length,
  );

  for (const [name, day] of entries) {
    const key = normalizeApostrophe(name);
    if (
      haystack.includes(key) ||
      normalizeApostrophe(cleaned) === key ||
      normalizeApostrophe(cleaned).startsWith(key)
    ) {
      return day;
    }
  }
  return null;
}

function normalizeApostrophe(value) {
  return String(value || '').replace(/['’ʻʼ]/g, "'");
}

/**
 * Найближчий день тижня.
 * allowToday=true → якщо сьогодні цей день, лишаємо сьогодні.
 * forceNextWeek=true → завжди беремо наступний тиждень.
 */
function nextWeekday(from, weekday, { allowToday = true, forceNextWeek = false } = {}) {
  const current = from.getDay();
  let delta = (weekday - current + 7) % 7;
  if (delta === 0) {
    if (forceNextWeek || !allowToday) delta = 7;
  } else if (forceNextWeek) {
    // вже майбутній день цього тижня — для «наступної п’ятниці» +7
    delta += 7;
  }
  return addDays(from, delta);
}

function makeDate(year, month, day) {
  if (month === undefined || month < 0 || month > 11) return null;
  if (!day || day < 1 || day > 31) return null;
  const date = new Date(year, month, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day
  ) {
    return null;
  }
  return startOfLocalDay(date);
}

function parseYmd(ymd) {
  const m = String(ymd).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return makeDate(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function normalizeYear(year) {
  if (year < 100) return 2000 + year;
  return year;
}

function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return startOfLocalDay(next);
}

function startOfLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function formatResolved(date) {
  const iso = toIsoDate(date);
  const display = `${date.getDate()} ${MONTH_NAMES_UK[date.getMonth()]} ${date.getFullYear()}`;
  return { display, iso };
}

function toIsoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeNullable(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text || text.toLowerCase() === 'null' || text === 'немає') return null;
  return text;
}

function todayContext(now = new Date()) {
  const date = startOfLocalDay(now);
  const weekdayNames = [
    'неділя',
    'понеділок',
    'вівторок',
    'середа',
    'четвер',
    "п'ятниця",
    'субота',
  ];
  return {
    iso: toIsoDate(date),
    display: `${date.getDate()} ${MONTH_NAMES_UK[date.getMonth()]} ${date.getFullYear()}`,
    weekday: weekdayNames[date.getDay()],
  };
}

module.exports = {
  resolveDeadline,
  normalizeDeadlineFields,
  todayContext,
  toIsoDate,
};
