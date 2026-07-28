/**
 * The runtime guard behind SECURITY.md rule 4: **`global.json` is the one file that leaves this
 * machine, so it must never contain a secret or a device-local path.**
 *
 * The type system already says so — `GlobalVaultDef` has no `folders` and no `cryptKeyRef`, and
 * `DeviceSettings` is a disjoint shape. That is a compile-time guarantee about code we wrote. It
 * is worth nothing against:
 *
 *  - a `global.json` hand-edited (or synced down from another device, or from a future/older
 *    version of this app) that carries extra keys,
 *  - `JSON.parse` producing an object that structurally satisfies `GlobalSettings` while carrying
 *    a `passphrase` alongside,
 *  - a future refactor that adds a field with a plausible-looking name.
 *
 * So every save runs {@link assertGlobalIsSyncSafe}, which walks the actual object graph and
 * throws before the bytes reach disk. It is deliberately over-strict: a false positive is a loud
 * error at development time, a false negative is a local path (or worse) uploaded to the cloud.
 */

/** Thrown when a document about to be written to the synced channel fails the guard. */
export class SyncSafetyError extends Error {
  readonly path: string;
  constructor(path: string, reason: string) {
    super(`global settings failed the sync-safety guard at ${path}: ${reason}`);
    this.name = 'SyncSafetyError';
    this.path = path;
  }
}

/**
 * Key names that may never appear anywhere in the synced document. Substring match,
 * case-insensitive, so `password2`, `cryptKeyRef` and `localPath` are all covered.
 *
 * `key` is on the list even though `cryptKeyRef` is only a handle: a handle has no business in the
 * synced file either, and the cost of banning the name outright is zero.
 */
const FORBIDDEN_KEY_PATTERNS = [
  'pass', // pass, password, password2, passphrase
  'secret',
  'token',
  'credential',
  'auth',
  'obscur',
  'salt',
  'key', // cryptKeyRef, apiKey, keyMaterial
  'localpath',
  'localdir',
  'homedir',
  'workdir',
];

/**
 * Shapes that mean "a path on somebody's computer".
 *
 * Note what is NOT here: a bare leading `/`. `GlobalVaultDef.scrambleRemotePath` is a path *inside
 * the Scramble account*, and the natural way to write it is `/vaults/photos`. Rather than carve
 * out an exception (which is exactly the hole a leaked `/home/lowry/photos` would slip through),
 * {@link assertGlobalIsSyncSafe} requires remote paths to be stored in their normalised,
 * leading-slash-free form — so a leading `/` anywhere in the document is itself a violation.
 */
const LOCAL_PATH_PATTERNS: ReadonlyArray<{ re: RegExp; why: string }> = [
  { re: /^[A-Za-z]:[\\/]/, why: 'looks like a Windows drive-letter path' },
  { re: /^\\\\/, why: 'looks like a Windows UNC path' },
  { re: /^\//, why: 'starts with "/" — absolute local path, or an un-normalised remote path' },
  { re: /^~[/\\]/, why: 'starts with "~/" — a home-relative local path' },
  { re: /\\/, why: 'contains a backslash — remote paths are "/"-separated even on Windows' },
  { re: /(^|\/)\.\.(\/|$)/, why: 'contains a ".." path segment' },
  { re: /^file:\/\//i, why: 'is a file:// URL' },
];

const MAX_DEPTH = 12;

function checkKeyName(key: string, at: string): void {
  const lower = key.toLowerCase();
  for (const pattern of FORBIDDEN_KEY_PATTERNS) {
    if (lower.includes(pattern)) {
      throw new SyncSafetyError(
        at,
        `field name contains ${JSON.stringify(pattern)} — secrets and device-local paths must ` +
          `never enter the synced settings channel (SECURITY.md rule 4)`,
      );
    }
  }
}

function checkStringValue(value: string, at: string): void {
  if (value.includes('\0')) throw new SyncSafetyError(at, 'contains a NUL byte');
  for (const { re, why } of LOCAL_PATH_PATTERNS) {
    if (re.test(value)) {
      throw new SyncSafetyError(at, `value ${why} (${JSON.stringify(truncate(value))})`);
    }
  }
}

function truncate(value: string): string {
  return value.length > 80 ? `${value.slice(0, 77)}...` : value;
}

function walk(node: unknown, at: string, depth: number, seen: WeakSet<object>): void {
  if (depth > MAX_DEPTH) throw new SyncSafetyError(at, 'document nests too deeply');

  if (typeof node === 'string') {
    checkStringValue(node, at);
    return;
  }
  if (node === null || typeof node !== 'object') {
    if (typeof node === 'function' || typeof node === 'symbol' || typeof node === 'bigint') {
      throw new SyncSafetyError(at, `value of type ${typeof node} is not JSON-serialisable`);
    }
    return;
  }
  if (seen.has(node)) throw new SyncSafetyError(at, 'document contains a cycle');
  seen.add(node);

  if (Array.isArray(node)) {
    node.forEach((item, i) => walk(item, `${at}[${i}]`, depth + 1, seen));
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const childPath = at === '' ? key : `${at}.${key}`;
    checkKeyName(key, childPath);
    walk(value, childPath, depth + 1, seen);
  }
}

/**
 * Walk `doc` and throw {@link SyncSafetyError} on the first sign of a secret or a local path.
 *
 * Called by `SettingsStore` immediately before serialising `global.json`. Safe to call on any
 * value; it never mutates, never logs, and never includes more than 80 characters of an offending
 * value in the message (the value could itself be the thing we do not want written down).
 */
export function assertGlobalIsSyncSafe(doc: unknown): void {
  walk(doc, '', 0, new WeakSet<object>());
}

/** Non-throwing form, for tests and for reporting rather than aborting. */
export function globalSyncSafetyViolation(doc: unknown): string | undefined {
  try {
    assertGlobalIsSyncSafe(doc);
    return undefined;
  } catch (err) {
    if (err instanceof SyncSafetyError) return err.message;
    throw err;
  }
}
