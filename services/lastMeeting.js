/**
 * Пошук матеріалів останньої зустрічі в recordings/.
 */

const fs = require('fs');
const path = require('path');

/**
 * @returns {{
 *   id: string,
 *   summaryPath: string|null,
 *   transcriptPath: string|null,
 *   summary: string,
 *   transcript: string,
 *   mtimeMs: number,
 * } | null}
 */
function findLatestMeeting(recordingsDir, { guildId = null } = {}) {
  if (!recordingsDir || !fs.existsSync(recordingsDir)) return null;

  const files = fs.readdirSync(recordingsDir);
  const summaryFiles = files.filter((name) => name.endsWith('.summary.txt'));
  if (!summaryFiles.length) {
    // Fallback: лише транскрипт / test transcript без summary.
    return findLatestTranscriptOnly(recordingsDir, files, guildId);
  }

  const ranked = summaryFiles
    .map((name) => {
      const summaryPath = path.join(recordingsDir, name);
      const stat = fs.statSync(summaryPath);
      const base = name.replace(/\.summary\.txt$/i, '');
      return {
        name,
        base,
        summaryPath,
        mtimeMs: stat.mtimeMs,
        guildScore: guildId && base.includes(`recording-${guildId}-`) ? 2 : 1,
      };
    })
    .sort((a, b) => {
      if (b.guildScore !== a.guildScore) return b.guildScore - a.guildScore;
      return b.mtimeMs - a.mtimeMs;
    });

  const best = ranked[0];
  if (!best) return null;

  const transcriptPath = resolveTranscriptPath(recordingsDir, best.base, files);
  const summary = readText(best.summaryPath);
  const transcript = transcriptPath ? readText(transcriptPath) : '';

  if (!summary && !transcript) return null;

  return {
    id: best.base,
    summaryPath: best.summaryPath,
    transcriptPath,
    summary,
    transcript,
    mtimeMs: best.mtimeMs,
  };
}

function findLatestTranscriptOnly(recordingsDir, files, guildId) {
  const candidates = files
    .filter((name) => {
      if (name.endsWith('.transcript.txt')) return true;
      if (!name.endsWith('.txt')) return false;
      if (name.endsWith('.summary.txt')) return false;
      if (name.endsWith('.tasks.json') || name.includes('.trello.')) return false;
      // recording-*.txt поруч із wav
      return name.startsWith('recording-') || name.startsWith('test-followup-');
    })
    .map((name) => {
      const full = path.join(recordingsDir, name);
      const stat = fs.statSync(full);
      const base = name
        .replace(/\.transcript\.txt$/i, '')
        .replace(/\.txt$/i, '');
      return {
        name,
        base,
        transcriptPath: full,
        mtimeMs: stat.mtimeMs,
        guildScore: guildId && base.includes(`recording-${guildId}-`) ? 2 : 1,
      };
    })
    .sort((a, b) => {
      if (b.guildScore !== a.guildScore) return b.guildScore - a.guildScore;
      return b.mtimeMs - a.mtimeMs;
    });

  const best = candidates[0];
  if (!best) return null;

  const transcript = readText(best.transcriptPath);
  if (!transcript) return null;

  return {
    id: best.base,
    summaryPath: null,
    transcriptPath: best.transcriptPath,
    summary: '',
    transcript,
    mtimeMs: best.mtimeMs,
  };
}

function resolveTranscriptPath(recordingsDir, base, files) {
  const preferred = [
    `${base}.transcript.txt`,
    `${base}.txt`,
  ];
  for (const name of preferred) {
    if (files.includes(name)) {
      return path.join(recordingsDir, name);
    }
  }
  return null;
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
};
