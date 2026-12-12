/**
 * Пошук матеріалів зустрічей у recordings/.
 */

const fs = require('fs');
const path = require('path');

/**
 * @returns {Array<{
 *   id: string,
 *   summaryPath: string|null,
 *   transcriptPath: string|null,
 *   summary: string,
 *   transcript: string,
 *   preview: string,
 *   title: string,
 *   when: Date,
 *   mtimeMs: number,
 *   source: 'recording'|'test'|'other',
 * }>}
 */
function listMeetings(recordingsDir, { guildId = null, limit = 20 } = {}) {
  if (!recordingsDir || !fs.existsSync(recordingsDir)) return [];

  const files = fs.readdirSync(recordingsDir);
  const byBase = new Map();

  for (const name of files) {
    const summaryMatch = name.match(/^(.*)\.summary\.txt$/i);
    if (summaryMatch) {
      const base = summaryMatch[1];
      const entry = ensureEntry(byBase, base, recordingsDir, name, true);
      entry.summaryPath = path.join(recordingsDir, name);
      entry.mtimeMs = Math.max(entry.mtimeMs, fs.statSync(entry.summaryPath).mtimeMs);
      continue;
    }

    if (name.endsWith('.transcript.txt')) {
      const base = name.replace(/\.transcript\.txt$/i, '');
      const entry = ensureEntry(byBase, base, recordingsDir, name, false);
      entry.transcriptPath = path.join(recordingsDir, name);
      entry.mtimeMs = Math.max(entry.mtimeMs, fs.statSync(entry.transcriptPath).mtimeMs);
      continue;
    }

    if (
      name.endsWith('.txt') &&
      !name.endsWith('.summary.txt') &&
      (name.startsWith('recording-') || name.startsWith('test-followup-'))
    ) {
      const base = name.replace(/\.txt$/i, '');
      const entry = ensureEntry(byBase, base, recordingsDir, name, false);
      if (!entry.transcriptPath) {
        entry.transcriptPath = path.join(recordingsDir, name);
        entry.mtimeMs = Math.max(entry.mtimeMs, fs.statSync(entry.transcriptPath).mtimeMs);
      }
    }
  }

  let meetings = [...byBase.values()]
    .map((entry) => {
      const summary = entry.summaryPath ? readText(entry.summaryPath) : '';
      const transcript = entry.transcriptPath ? readText(entry.transcriptPath) : '';
      if (!summary && !transcript) return null;

      const when = parseMeetingDate(entry.id) || new Date(entry.mtimeMs);
      const preview = buildPreview(summary, transcript);
      const title = buildTitle(summary, entry.id, when);

      return {
        id: entry.id,
        summaryPath: entry.summaryPath,
        transcriptPath: entry.transcriptPath,
        summary,
        transcript,
        preview,
        title,
        when,
        mtimeMs: entry.mtimeMs,
        source: detectSource(entry.id),
        guildScore:
          guildId && entry.id.includes(`recording-${guildId}-`) ? 2 : 1,
      };
    })
    .filter(Boolean);

  meetings.sort((a, b) => {
    if (guildId && b.guildScore !== a.guildScore) return b.guildScore - a.guildScore;
    return b.mtimeMs - a.mtimeMs;
  });

  if (limit > 0) meetings = meetings.slice(0, limit);
  return meetings;
}

function findLatestMeeting(recordingsDir, options = {}) {
  const meetings = listMeetings(recordingsDir, { ...options, limit: 1 });
  return meetings[0] || null;
}

function ensureEntry(byBase, base, recordingsDir, name, isSummary) {
  if (!byBase.has(base)) {
    byBase.set(base, {
      id: base,
      summaryPath: null,
      transcriptPath: null,
      mtimeMs: 0,
    });
  }
  return byBase.get(base);
}

function detectSource(id) {
  if (String(id).startsWith('recording-')) return 'recording';
  if (String(id).startsWith('test-followup-')) return 'test';
  return 'other';
}

function parseMeetingDate(id) {
  // recording-<guildId>-2026-03-12T10-22-33-123Z
  // test-followup-2026-03-12T10-22-33-123Z
  const match = String(id).match(
    /(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?Z?)$/,
  );
  if (!match) return null;
  const isoLike = match[1]
    .replace(/T(\d{2})-(\d{2})-(\d{2})/, 'T$1:$2:$3')
    .replace(/-(\d+)Z$/, '.$1Z');
  const date = new Date(isoLike);
  return Number.isNaN(date.getTime()) ? null : date;
}

function buildTitle(summary, id, when) {
  const fromSummary = extractSection(summary, 'Підсумок') || extractSection(summary, 'Summary');
  if (fromSummary) {
    const firstLine = fromSummary
      .split(/\n/)
      .map((line) => line.replace(/^[-*•]\s*/, '').trim())
      .find(Boolean);
    if (firstLine) {
      return truncateText(firstLine.replace(/\s+/g, ' '), 80);
    }
  }

  const source =
    detectSource(id) === 'test'
      ? 'Тестова зустріч'
      : detectSource(id) === 'recording'
        ? 'Голосова зустріч'
        : 'Зустріч';
  return `${source} · ${formatMeetingWhen(when)}`;
}

function buildPreview(summary, transcript) {
  const section =
    extractSection(summary, 'Підсумок') ||
    extractSection(summary, 'Summary') ||
    extractSection(summary, 'Рішення') ||
    summary;
  const text = (section || transcript || '').replace(/\s+/g, ' ').trim();
  if (!text) return 'Підсумок відсутній';
  return truncateText(text, 280);
}

function extractSection(markdown, heading) {
  const raw = String(markdown || '');
  if (!raw.trim()) return '';
  const re = new RegExp(
    `^##\\s*${escapeRegExp(heading)}\\s*$([\\s\\S]*?)(?=^##\\s+|$)`,
    'im',
  );
  const match = raw.match(re);
  return match ? match[1].trim() : '';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatMeetingWhen(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return 'без дати';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function truncateText(text, max) {
  const value = String(text || '').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

module.exports = {
  findLatestMeeting,
  listMeetings,
  formatMeetingWhen,
};
