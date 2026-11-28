import path from 'node:path';

export const TITLE_MAX = 120;
const PART_RE = /^(.*?)[\s\-–—_,]*\bpart\s*(\d{1,4})\s*$/i;

/** Strip characters that break file names on common systems; collapse whitespace. */
export function sanitizeTitle(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, TITLE_MAX)
    .trim();
}

/** "Website build Part 3" → { base: 'Website build', part: 3 }. */
export function splitPart(title) {
  const m = PART_RE.exec(title || '');
  if (m && m[1].trim()) return { base: m[1].trim(), part: Number(m[2]) };
  return { base: (title || '').trim(), part: null };
}

const pad = (n) => String(n).padStart(2, '0');
export function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

/**
 * Drive file name for one recorded file:
 *   "<title or client> – YYYY-MM-DD HH-mm[ – file N].ext"
 * Falls back to OBS's own file name when there is neither a title nor a client.
 * "file N" only appears when OBS split one recording into several files.
 */
export function driveFileName({ title, clientName, startedAt, sourcePath, segmentIndex = 0, multiFile = false }) {
  const ext = path.extname(sourcePath || '');
  const label = sanitizeTitle(title) || sanitizeTitle(clientName);
  if (!label) return path.basename(sourcePath || 'recording');
  const file = multiFile ? ` – file ${segmentIndex + 1}` : '';
  return `${label} – ${stamp(startedAt || Date.now())}${file}${ext}`;
}

/**
 * The last `limit` distinct video names used for a client, newest first.
 * Names that differ only by "Part N" are one series; `next` is the follow-on
 * name to prefill ("Part N+1", or "Part 2" when the earlier one had no part).
 */
export function titleSuggestions(sessions, clientId, limit = 5) {
  if (!clientId) return [];
  const seen = new Map();
  const ordered = [...sessions].filter((s) => s?.title && s.clientSnapshot?.clientId === clientId)
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  for (const s of ordered) {
    const { base, part } = splitPart(s.title);
    const key = base.toLowerCase();
    const entry = seen.get(key);
    if (!entry) {
      if (seen.size >= limit) continue;
      seen.set(key, { base, last: s.title, lastAt: s.startedAt || null, maxPart: part || 1 });
    } else if ((part || 1) > entry.maxPart) entry.maxPart = part || 1;
  }
  return [...seen.values()].map((e) => ({ base: e.base, last: e.last, lastAt: e.lastAt, next: sanitizeTitle(`${e.base} Part ${e.maxPart + 1}`) }));
}
