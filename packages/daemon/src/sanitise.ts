/**
 * Response sanitisation — the last line of defence on `settings.get`.
 *
 * `GlobalSettings`/`DeviceSettings` hold no secrets **by type** (that is the whole point of the
 * disjoint shapes in `core/settings/types.ts`), so in a correct build this function has nothing to
 * do. It exists because "by type" stops being a guarantee the moment someone adds a field, and a
 * settings document is the single most likely place for that mistake to land. It is applied on the
 * way out, to the actual object about to be serialised — the same discipline
 * `assertGlobalIsSyncSafe` applies on the way in.
 *
 * Deliberately NOT `core`'s `redact()`: that one truncates strings at 512 chars and arrays at 50
 * items, which is right for a log line and wrong for a response the GUI renders — silently
 * dropping the 51st vault would be a bug, not a hardening.
 */

/** Key names whose values never leave the daemon. Substring, case-insensitive. */
const SECRET_KEY_PATTERNS = [
  'password',
  'passphrase',
  'secret',
  'token',
  'credential',
  'authorization',
  'obscured',
  'privatekey',
  'apikey',
];

export const REDACTED = '[redacted]';

const MAX_DEPTH = 12;

export function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEY_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Deep copy with every secret-shaped field replaced by {@link REDACTED}.
 *
 * Structure, lengths and ordering are otherwise preserved exactly, so a client can round-trip the
 * document it gets back through the settings ops.
 */
export function stripSecrets(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item, depth + 1));
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKey(key) ? REDACTED : stripSecrets(item, depth + 1);
  }
  return out;
}
