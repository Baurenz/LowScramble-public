/**
 * Redaction for anything that might be logged, attached to an error, or serialised for a
 * diagnostic.
 *
 * The threat this closes is mundane and easy to reintroduce: an rc call fails, someone writes
 * `JSON.stringify(params)` into the error message, and an obscured vault password (or a
 * `:pass=` connection string) ends up in a log file that gets pasted into a bug report. Every
 * value crossing into a message goes through {@link redact} instead.
 *
 * The rule is intentionally over-broad — false positives cost nothing but a `[redacted]` in a log
 * line, false negatives cost a leaked key.
 */

/** Placeholder substituted for anything considered sensitive. */
export const REDACTED = '[redacted]';

/**
 * Object keys whose values are always replaced. Matched case-insensitively as substrings, so
 * `password2`, `RCLONE_CONFIG_V_1_PASSWORD` and `rcPass` are all covered.
 */
const SENSITIVE_KEY_PATTERNS = [
  'pass', // pass, password, password2, rc-pass, RCLONE_RC_PASS
  'secret',
  'token',
  'passphrase',
  'credential',
  'authorization',
  'auth',
  'obscure',
  'key', // cryptKeyRef is a handle, not a key — but erring toward redaction is the point
];

/**
 * rclone connection strings embed backend options inline, e.g.
 * `:crypt,password=XXXX,remote=base:path`. Redact the value of any `password`-ish option inside
 * such a string while keeping the rest legible for debugging.
 */
const CONNECTION_STRING_SECRET =
  /((?:^|[,:\s])(?:pass|password|password2|secret|token|key)\s*=\s*)([^,\s]+)/gi;

const MAX_STRING_CHARS = 512;
const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 50;

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PATTERNS.some((p) => lower.includes(p));
}

/**
 * Optional transform applied to **every string value before it is truncated**. The daemon's logger
 * passes its literal-secret scrub here: `redactString` caps strings at {@link MAX_STRING_CHARS}, and
 * a registered secret straddling that boundary would otherwise be cut in half and slip past a scrub
 * that ran only on the already-truncated output. Scrubbing first closes that gap.
 */
export type RedactTransform = (value: string) => string;

function redactString(value: string, transform?: RedactTransform): string {
  const pre = transform !== undefined ? transform(value) : value;
  const scrubbed = pre.replace(CONNECTION_STRING_SECRET, `$1${REDACTED}`);
  return scrubbed.length > MAX_STRING_CHARS
    ? `${scrubbed.slice(0, MAX_STRING_CHARS)}…[truncated]`
    : scrubbed;
}

/**
 * Deep-copy `value` with sensitive fields replaced, strings capped, and cycles broken. Always
 * returns something safe to `JSON.stringify` — it never throws, because a redaction failure must
 * not be able to take down the code path that was merely trying to log.
 *
 * `transform`, when given, runs on every string **before** it is truncated (see
 * {@link RedactTransform}); the daemon's logger uses it to scrub registered secrets ahead of the
 * length cap so a secret spanning the truncation boundary cannot survive as a partial prefix.
 */
export function redact(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  transform?: RedactTransform,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, transform);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;

  if (depth >= MAX_DEPTH) return '[depth-limited]';

  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message, transform) };
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    // Byte arrays in this codebase are key material or ciphertext. Never render the contents.
    return `[bytes:${String(value.length)}]`;
  }

  const obj = value as object;
  if (seen.has(obj)) return '[circular]';
  seen.add(obj);

  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_ARRAY_ITEMS).map((v) => redact(v, depth + 1, seen, transform));
    return value.length > MAX_ARRAY_ITEMS
      ? [...head, `…[${String(value.length - MAX_ARRAY_ITEMS)} more]`]
      : head;
  }

  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redact(v, depth + 1, seen, transform);
  }
  return out;
}

/** Convenience: a redacted, single-line JSON rendering suitable for a log line. */
export function redactToString(value: unknown): string {
  try {
    return JSON.stringify(redact(value)) ?? String(value);
  } catch {
    return '[unserialisable]';
  }
}
