/**
 * Every number the user sees passes through here.
 *
 * The control contract marks almost every progress field optional (`totalBytes`, `speedBps`,
 * `etaSeconds`, …) because rclone does not always know them. So every formatter takes
 * `| undefined` and returns a typographic em dash rather than `NaN`, `undefined` or `Infinity` —
 * an unknown value is a legitimate state in a sync client, not a bug to paper over.
 */

/** What we render when a value is genuinely unknown. Never "0", never blank. */
export const UNKNOWN = '—';

function finite(value: number | undefined | null): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;

export function formatBytes(bytes: number | undefined | null, fallback = UNKNOWN): string {
  if (!finite(bytes) || bytes < 0) return fallback;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${BYTE_UNITS[unit] ?? 'B'}`;
}

/**
 * Decimal GB/TB, for the upload allowance only.
 *
 * The 70 GB cap is quoted by Scramble in decimal GB. Rendering it through {@link formatBytes}
 * (binary) prints "65.2 GiB" — a third number, disagreeing with both the vendor and the daemon's
 * own messages, about the one quantity the user is being asked to reason about.
 */
export function formatQuotaBytes(bytes: number | undefined | null, fallback = UNKNOWN): string {
  if (!finite(bytes) || bytes < 0) return fallback;
  if (bytes >= 1_000_000_000_000) return `${(bytes / 1_000_000_000_000).toFixed(1)} TB`;
  const gb = bytes / 1_000_000_000;
  if (gb >= 10 || gb === 0) return `${String(Math.round(gb))} GB`;
  return `${gb.toFixed(1)} GB`;
}

/**
 * A clock time for an epoch-ms instant, e.g. "04:20" — or "tomorrow at 04:20" when it is not today.
 *
 * Every other time helper here parses ISO strings; the quota fields are epoch ms.
 */
export function formatWhen(epochMs: number | undefined | null): string {
  if (!finite(epochMs)) return UNKNOWN;
  const when = new Date(epochMs);
  const time = when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  if (when.toDateString() === now.toDateString()) return time;
  const tomorrow = new Date(now.getTime() + 86_400_000);
  if (when.toDateString() === tomorrow.toDateString()) return `tomorrow at ${time}`;
  return `${when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} at ${time}`;
}

export function formatRate(bytesPerSecond: number | undefined | null): string {
  if (!finite(bytesPerSecond) || bytesPerSecond <= 0) return UNKNOWN;
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** Whole-count formatting with thousands separators; used for file counts. */
export function formatCount(count: number | undefined | null): string {
  if (!finite(count)) return UNKNOWN;
  return Math.round(count).toLocaleString();
}

/** `2 min 30 s`, `1 h 4 min`, `18 s`. Used for ETA and for run durations. */
export function formatDuration(seconds: number | undefined | null): string {
  if (!finite(seconds) || seconds < 0) return UNKNOWN;
  const total = Math.round(seconds);
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    const rest = total % 60;
    return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
  }
  const hours = Math.floor(minutes / 60);
  const restMin = minutes % 60;
  if (hours < 24) return restMin === 0 ? `${hours} h` : `${hours} h ${restMin} min`;
  const days = Math.floor(hours / 24);
  return `${days} d ${hours % 24} h`;
}

export function formatEta(seconds: number | undefined | null): string | undefined {
  if (!finite(seconds) || seconds <= 0) return undefined;
  return `${formatDuration(seconds)} left`;
}

/** Clamped 0–100 integer, or `undefined` when the total is unknown (→ indeterminate UI). */
export function percentOf(done: number | undefined, total: number | undefined): number | undefined {
  if (!finite(done) || !finite(total) || total <= 0) return undefined;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

export function formatPercent(value: number | undefined): string {
  return value === undefined ? UNKNOWN : `${value}%`;
}

function parseIso(iso: string | undefined | null): number | undefined {
  if (typeof iso !== 'string' || iso === '') return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

/** `just now`, `4 min ago`, `3 h ago`, `2 d ago`. `never` when there is no timestamp at all. */
export function formatRelative(iso: string | undefined | null, never = 'never'): string {
  const ms = parseIso(iso);
  if (ms === undefined) return iso === undefined || iso === null ? never : 'unknown';
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < 0) return 'just now';
  // Below 90 s the minute bucket would round down to "0 min ago", which reads as broken.
  if (seconds < 90) return 'just now';
  // Floor, not round, so the label never jumps to "60 min ago" a second before the hour bucket.
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 86_400 * 7) return `${Math.floor(seconds / 86_400)} d ago`;
  return formatAbsolute(iso);
}

/** Local absolute time, used in tooltips so a relative label is never the only source of truth. */
export function formatAbsolute(iso: string | undefined | null): string {
  const ms = parseIso(iso);
  if (ms === undefined) return UNKNOWN;
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatClock(iso: string | undefined | null): string {
  const ms = parseIso(iso);
  if (ms === undefined) return UNKNOWN;
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * Paths are the content of this app and they are long. Truncate in the MIDDLE — the head (which
 * drive/home it is on) and the tail (which folder it is) both carry meaning; the middle rarely
 * does. Callers always pair this with a `title` holding the full path.
 */
export function middleTruncate(text: string, max = 52): string {
  if (text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.55);
  const tail = keep - head;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

/** Last path segment, tolerant of both separators because the daemon may be on another OS. */
export function basename(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

/** Split a path into breadcrumb segments, keeping the root (`/`, `C:\`) as the first crumb. */
export function pathSegments(path: string): { label: string; path: string }[] {
  const windows = /^[A-Za-z]:[/\\]/.test(path);
  const sep = windows || path.includes('\\') ? '\\' : '/';
  const parts = path.split(/[/\\]+/).filter((p) => p !== '');
  const crumbs: { label: string; path: string }[] = [];
  if (windows) {
    const root = `${parts[0] ?? ''}${sep}`;
    crumbs.push({ label: root, path: root });
    let cursor = root;
    for (const part of parts.slice(1)) {
      cursor = cursor.endsWith(sep) ? `${cursor}${part}` : `${cursor}${sep}${part}`;
      crumbs.push({ label: part, path: cursor });
    }
    return crumbs;
  }
  crumbs.push({ label: '/', path: '/' });
  let cursor = '';
  for (const part of parts) {
    cursor = `${cursor}/${part}`;
    crumbs.push({ label: part, path: cursor });
  }
  return crumbs;
}

/** Normalise a user-typed remote subpath: `/`-separated, no leading slash, no `.`/`..`. */
export function normaliseRemoteSubpath(input: string): string {
  return input
    .split(/[/\\]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .join('/');
}

/** `device-name · linux` style joiner that drops unknown parts instead of printing `undefined`. */
export function joinMeta(...parts: (string | undefined | null | false)[]): string {
  const kept = parts.filter((p): p is string => typeof p === 'string' && p.trim() !== '');
  return kept.length === 0 ? UNKNOWN : kept.join(' · ');
}
