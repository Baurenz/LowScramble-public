/**
 * Argument parsing → a fully-resolved {@link CommandPlan}.
 *
 * This module is pure: it never touches the network, the daemon, the clock or the terminal. It
 * takes `argv` plus an explicit {@link ParseContext} and returns either a plan or throws a
 * {@link UsageError}. That is what makes the whole CLI surface unit-testable without a daemon.
 *
 * Note what is deliberately NOT parsed here: a bearer token. `--token` is accepted by the parser
 * only so we can reject it with a real explanation — argv is world-readable via `/proc/<pid>/cmdline`
 * on Linux, so a token (or any secret) must come from the environment or an interactive prompt.
 */
import { parseArgs } from 'node:util';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import {
  DEFAULT_TAILSCALE_PORT,
  type DeviceSettingsPatch,
  type QuotaChoice,
  type UploadPriority,
} from '@lowscramble/ipc';
import { UsageError } from './errors.js';
import type { VaultMode } from './types.js';

export interface GlobalOptions {
  json: boolean;
  follow: boolean;
  yes: boolean;
  /** Explicit `--color` / `--no-color`; undefined = auto-detect. */
  color?: boolean;
  /** Tailscale IPv4 of a daemon on another tailnet device (ADR-0007). */
  host?: string;
  port?: number;
}

export type CommandPlan =
  | { kind: 'help'; topic?: string }
  | { kind: 'version' }
  | { kind: 'status' }
  | { kind: 'login'; email: string }
  | { kind: 'logout' }
  | { kind: 'vault.list' }
  | {
      kind: 'vault.add';
      name: string;
      mode: VaultMode;
      scrambleRemotePath?: string;
      /** ADR-0014. `true` adds our own crypt layer on top and makes the CLI prompt for a passphrase. */
      extraEncryption: boolean;
    }
  | { kind: 'vault.rm'; vaultId: string; deleteRemote: boolean }
  | { kind: 'vault.unlock'; vaultId: string }
  | { kind: 'vault.lock'; vaultId: string }
  | {
      kind: 'folder.add';
      vaultId: string;
      localPath: string;
      remoteSubpath?: string;
      mode?: VaultMode;
    }
  | { kind: 'folder.list'; vaultId: string }
  | { kind: 'folder.rm'; vaultId: string; pairId: string }
  | { kind: 'folder.priority'; vaultId: string; pairId: string; priority: UploadPriority }
  | { kind: 'sync.now'; vaultId: string; pairId?: string }
  | { kind: 'sync.cancel'; vaultId: string; pairId?: string }
  | { kind: 'sync.resync'; vaultId: string; pairId: string }
  | { kind: 'sync.decide'; vaultId: string; pairId: string; choice: QuotaChoice }
  | { kind: 'sync.unstage'; vaultId: string; pairId: string }
  | { kind: 'conflict.list'; vaultId?: string }
  | {
      kind: 'conflict.resolve';
      vaultId: string;
      pairId: string;
      path: string;
      keep: 'local' | 'remote';
    }
  | { kind: 'activity'; limit: number }
  | { kind: 'settings.get' }
  | { kind: 'settings.set'; patch: DeviceSettingsPatch }
  | RestorePlan
  | VerifyPlan
  | ProofPlan;

/**
 * `lowscramble restore` — rebuild a whole machine onto a disk on another machine from one of its
 * restore points. Parsed here (pure); executed by `restore.ts`, which is the only place that opens
 * an ssh connection.
 */
/**
 * `lowscramble verify` — prove a machine's restore points are readable and intact, from here:
 * `restic check --read-data-subset=K/N` (really downloads and decrypts that slice of the repository)
 * plus a verified restore of a few sample paths. Needs the repository passphrase, nothing else.
 */
export interface VerifyPlan {
  kind: 'verify';
  machine: string;
  repo: string;
  /** `K/N` — check slice K of N. */
  subset: string;
  samples: string[];
  passphraseFile?: string;
  passphraseFrom?: string;
  /** Scratch directory for the sample restore (deleted afterwards). */
  tmpDir?: string;
  /**
   * Record what this run proved on the daemon that OWNS the machine (`backup.proof`), so its card
   * can say "tested". `host`/`port` name that daemon when it is not the one this CLI is connected to
   * (the usual case: the verifier is another host); the token comes from $SCRAMBLESYNC_RECORD_TOKEN.
   */
  record?: { machineId: string; host?: string; port?: number };
}

/**
 * `lowscramble proof` — tell the daemon that owns a machine that a restore point was tested (or that
 * a test failed): the manual drill, and the boot rehearsal's way of reporting. The daemon stamps the
 * time. Use the global `--host` to reach the owning daemon.
 */
export interface ProofPlan {
  kind: 'proof';
  machineId: string;
  tier: 'readable' | 'restored' | 'booted' | 'drilled';
  ok: boolean;
  snapshotId?: string;
  message: string;
  reporter?: string;
}

export interface RestorePlan {
  kind: 'restore';
  /** `cloudserver` → repository `machine-backups/cloudserver-linux`, unless {@link repo} is given. */
  machine: string;
  repo: string;
  /** `local`, or `[user@]host` reached over ssh while it runs a rescue system. */
  to: string;
  snapshot: string;
  disk: string;
  sourceDisk?: string;
  passphraseFile?: string;
  /** `host:path` — fetched with `ssh host cat path`, e.g. an escrow copy on another machine. */
  passphraseFrom?: string;
  sudo: boolean;
  reboot: boolean;
  includes: string[];
  /** Must equal {@link disk} for anything to be erased. Absent = print the plan and stop. */
  yesErase?: string;
}

export interface Cli {
  plan: CommandPlan;
  global: GlobalOptions;
}

export interface ParseContext {
  /** Used to absolutise relative local paths — only ever for a *local* daemon. */
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export const DEFAULT_ACTIVITY_LIMIT = 50;

const OPTION_CONFIG = {
  json: { type: 'boolean' },
  follow: { type: 'boolean', short: 'f' },
  yes: { type: 'boolean', short: 'y' },
  limit: { type: 'string', short: 'n' },
  host: { type: 'string' },
  port: { type: 'string' },
  token: { type: 'string' },
  mode: { type: 'string' },
  remote: { type: 'string' },
  keep: { type: 'string' },
  choice: { type: 'string' },
  'delete-remote': { type: 'boolean' },
  to: { type: 'string' },
  subset: { type: 'string' },
  sample: { type: 'string', multiple: true },
  tmp: { type: 'string' },
  snapshot: { type: 'string' },
  disk: { type: 'string' },
  'source-disk': { type: 'string' },
  repo: { type: 'string' },
  'passphrase-file': { type: 'string' },
  'passphrase-from': { type: 'string' },
  sudo: { type: 'boolean' },
  'no-reboot': { type: 'boolean' },
  include: { type: 'string', multiple: true },
  'yes-erase': { type: 'string' },
  record: { type: 'string' },
  'record-to': { type: 'string' },
  tier: { type: 'string' },
  pass: { type: 'boolean' },
  fail: { type: 'boolean' },
  message: { type: 'string' },
  reporter: { type: 'string' },
  color: { type: 'boolean' },
  'no-color': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
} as const;

interface RawOptions {
  json?: boolean | undefined;
  follow?: boolean | undefined;
  yes?: boolean | undefined;
  limit?: string | undefined;
  host?: string | undefined;
  port?: string | undefined;
  token?: string | undefined;
  mode?: string | undefined;
  remote?: string | undefined;
  keep?: string | undefined;
  choice?: string | undefined;
  'delete-remote'?: boolean | undefined;
  to?: string | undefined;
  subset?: string | undefined;
  sample?: string[] | undefined;
  tmp?: string | undefined;
  snapshot?: string | undefined;
  disk?: string | undefined;
  'source-disk'?: string | undefined;
  repo?: string | undefined;
  'passphrase-file'?: string | undefined;
  'passphrase-from'?: string | undefined;
  sudo?: boolean | undefined;
  'no-reboot'?: boolean | undefined;
  include?: string[] | undefined;
  'yes-erase'?: string | undefined;
  record?: string | undefined;
  'record-to'?: string | undefined;
  tier?: string | undefined;
  pass?: boolean | undefined;
  fail?: boolean | undefined;
  message?: string | undefined;
  reporter?: string | undefined;
  /** ADR-0014: opt in to our own crypt layer on top of Scramble's end-to-end encryption. */
  'encrypt-with-passphrase'?: boolean | undefined;
  color?: boolean | undefined;
  'no-color'?: boolean | undefined;
  help?: boolean | undefined;
  version?: boolean | undefined;
}

function parseMode(value: string | undefined): VaultMode | undefined {
  if (value === undefined) return undefined;
  if (value === 'sync' || value === 'backup') return value;
  throw new UsageError(
    `--mode must be "sync" or "backup", got "${value}"`,
    'sync = two-way (deletes propagate both ways); backup = one-way local→cloud, deletes go to the vault trash.',
  );
}

function parseIntOption(value: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(value)) throw new UsageError(`${name} must be a positive integer, got "${value}"`);
  const n = Number(value);
  if (n < min || n > max) throw new UsageError(`${name} must be between ${min} and ${max}, got ${n}`);
  return n;
}

/** Accepts the wire name and its kebab-case spelling, so `--` style keys work too. */
const SETTINGS_KEYS: Record<string, keyof DeviceSettingsPatch> = {
  devicename: 'deviceName',
  'device-name': 'deviceName',
  bandwidthkibps: 'bandwidthKiBps',
  'bandwidth-kibps': 'bandwidthKiBps',
  bandwidth: 'bandwidthKiBps',
  autosyncenabled: 'autoSyncEnabled',
  'auto-sync-enabled': 'autoSyncEnabled',
  autosync: 'autoSyncEnabled',
  launchatlogin: 'launchAtLogin',
  'launch-at-login': 'launchAtLogin',
  // Spelled as a PERCENT on the command line, stored as a fraction. Nobody thinks about their
  // daily upload allowance in units of 0.8, and `settings set dailyUploadPercent 0.8` would
  // silently mean "0.8 % of the cap" — a 560 MB day — which is exactly the kind of quiet
  // off-by-100 a CLI should make unrepresentable.
  dailyuploadpercent: 'quotaCeilingFraction',
  'daily-upload-percent': 'quotaCeilingFraction',
  quotaceilingfraction: 'quotaCeilingFraction',
  // Where the three external binaries live, for a service manager whose PATH does not include the
  // package manager's shim directory — the same trap `systemd/launch.sh` exists for. Settable from
  // here precisely because the machine that needs them set is usually the headless one.
  rclonepath: 'rclonePath',
  'rclone-path': 'rclonePath',
  scrambleclipath: 'scrambleCliPath',
  'scramble-cli-path': 'scrambleCliPath',
  resticpath: 'resticPath',
  'restic-path': 'resticPath',
};

export function settingsKeyNames(): string[] {
  return [
    'deviceName',
    'bandwidthKiBps',
    'autoSyncEnabled',
    'launchAtLogin',
    'dailyUploadPercent',
    'rclonePath',
    'scrambleCliPath',
    'resticPath',
  ];
}

function parseBoolValue(value: string, key: string): boolean {
  const v = value.toLowerCase();
  if (['true', 'yes', 'on', '1', 'enabled'].includes(v)) return true;
  if (['false', 'no', 'off', '0', 'disabled'].includes(v)) return false;
  throw new UsageError(`${key} expects a boolean (true/false), got "${value}"`);
}

/** `settings set <key> <value>` → a typed {@link DeviceSettingsPatch}. Pure; exported for tests. */
export function parseSettingsPatch(key: string, value: string): DeviceSettingsPatch {
  const canonical = SETTINGS_KEYS[key.toLowerCase()];
  if (canonical === undefined) {
    throw new UsageError(
      `unknown setting "${key}"`,
      `settable keys: ${settingsKeyNames().join(', ')} (global settings are managed by the daemon and synced, not set here)`,
    );
  }
  switch (canonical) {
    case 'deviceName': {
      if (value.trim() === '') throw new UsageError('deviceName must not be empty');
      return { deviceName: value };
    }
    case 'bandwidthKiBps': {
      const v = value.toLowerCase();
      // An explicit "no limit" must be expressible — the patch type models that as null, which is
      // meaningfully different from omitting the key (= leave unchanged).
      if (['none', 'null', 'unlimited', 'off', '0'].includes(v)) return { bandwidthKiBps: null };
      return { bandwidthKiBps: parseIntOption(value, 'bandwidthKiBps', 1, 1_000_000_000) };
    }
    case 'autoSyncEnabled':
      return { autoSyncEnabled: parseBoolValue(value, 'autoSyncEnabled') };
    case 'launchAtLogin':
      return { launchAtLogin: parseBoolValue(value, 'launchAtLogin') };
    case 'quotaCeilingFraction': {
      const percent = parseIntOption(value.replace(/%$/, ''), 'dailyUploadPercent', 5, 100);
      // The floor is 5 %, not 1 %: below that a day's plan is smaller than the minimum staged run,
      // so every large folder would be held with nothing on offer but "dismiss".
      return { quotaCeilingFraction: percent / 100 };
    }
    case 'rclonePath':
      return { rclonePath: parseBinaryPath(value) };
    case 'scrambleCliPath':
      return { scrambleCliPath: parseBinaryPath(value) };
    case 'resticPath':
      return { resticPath: parseBinaryPath(value) };
  }
}

/**
 * A binary path, or the words that mean "go back to resolving it via `PATH`".
 *
 * The same "no limit" idiom `bandwidthKiBps` uses above, for the same reason: clearing a setting
 * has to be expressible on a command line where every value is a string, and `settings set
 * resticPath ""` is awkward to type and easy to get eaten by a shell. Absoluteness is checked by
 * the daemon, not here — one definition of the rule, and it is the side that has to spawn the thing.
 */
function parseBinaryPath(value: string): string | null {
  return ['none', 'null', 'default', 'path', ''].includes(value.trim().toLowerCase())
    ? null
    : value.trim();
}

function arg(args: readonly string[], i: number, name: string, usage: string): string {
  const v = args[i];
  if (v === undefined || v === '') throw new UsageError(`missing <${name}>`, `usage: ${usage}`);
  return v;
}

function noExtra(args: readonly string[], max: number, usage: string): void {
  if (args.length > max) {
    throw new UsageError(`unexpected argument "${args[max] ?? ''}"`, `usage: ${usage}`);
  }
}

/**
 * Resolve a local path for the DAEMON's filesystem. When `--host` points at another machine, a
 * relative path resolved against *our* cwd would silently mean something else over there — so we
 * refuse instead of guessing.
 */
function daemonPath(p: string, ctx: ParseContext, remote: boolean, usage: string): string {
  if (isAbsolute(p)) return p;
  if (remote) {
    throw new UsageError(
      `"${p}" is a relative path, but --host targets a daemon on another machine`,
      `pass an absolute path as it exists on that machine's filesystem — usage: ${usage}`,
    );
  }
  return resolvePath(ctx.cwd, p);
}

function readGlobals(o: RawOptions, ctx: ParseContext): GlobalOptions {
  if (o.token !== undefined) {
    throw new UsageError(
      'refusing to accept a bearer token on the command line',
      'argv is world-readable (e.g. /proc/<pid>/cmdline) — export it as $SCRAMBLESYNC_TOKEN instead, or let the CLI prompt you for it.',
    );
  }
  if (o.color === true && o['no-color'] === true) {
    throw new UsageError('--color and --no-color are mutually exclusive');
  }

  const host = o.host ?? ctx.env['SCRAMBLESYNC_HOST'];
  const rawPort = o.port ?? ctx.env['SCRAMBLESYNC_PORT'];
  if (o.port !== undefined && host === undefined) {
    throw new UsageError('--port has no meaning without --host', 'the local transport is a Unix socket / named pipe, not a TCP port (ADR-0004)');
  }
  const port = host !== undefined ? (rawPort !== undefined ? parseIntOption(rawPort, '--port', 1, 65535) : DEFAULT_TAILSCALE_PORT) : undefined;

  const color = o['no-color'] === true ? false : o.color === true ? true : undefined;

  return {
    json: o.json === true,
    follow: o.follow === true,
    yes: o.yes === true,
    ...(color !== undefined ? { color } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

const U = {
  login: 'lowscramble login <email>',
  vaultAdd:
    'lowscramble vault add <name> [--mode sync|backup] [--remote <path>] [--encrypt-with-passphrase]',
  vaultRm: 'lowscramble vault rm <vaultId> [--delete-remote]',
  vaultUnlock: 'lowscramble vault unlock <vaultId>',
  vaultLock: 'lowscramble vault lock <vaultId>',
  folderAdd: 'lowscramble folder add <vaultId> <localPath> [--remote <subpath>] [--mode sync|backup]',
  folderList: 'lowscramble folder list <vaultId>',
  folderRm: 'lowscramble folder rm <vaultId> <pairId>',
  folderPriority: 'lowscramble folder priority <vaultId> <pairId> <first|normal|last>',
  syncNow: 'lowscramble sync now <vaultId> [pairId] [-f]',
  syncCancel: 'lowscramble sync cancel <vaultId> [pairId]',
  syncResync: 'lowscramble sync resync <vaultId> <pairId>',
  syncDecide: 'lowscramble sync decide <vaultId> <pairId> --choice wait|today-only|daily|dismiss',
  syncUnstage: 'lowscramble sync unstage <vaultId> <pairId>',
  conflicts: 'lowscramble conflicts [vaultId]',
  conflictResolve: 'lowscramble conflicts resolve <vaultId> <pairId> <path> --keep local|remote',
  activity: 'lowscramble activity [-n 50] [-f]',
  settingsSet: 'lowscramble settings set <key> <value>',
  restore:
    'lowscramble restore <machine> --to <local|[user@]host> --disk /dev/sda [--snapshot latest|<id>] (--passphrase-file <path> | --passphrase-from <host:path>) [--yes-erase /dev/sda]',
} as const;

/** Parse `argv` (without node/script) into a plan. Throws {@link UsageError} on anything invalid. */
export function parseCli(argv: readonly string[], ctx: ParseContext): Cli {
  let positionals: string[];
  let values: RawOptions;
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: OPTION_CONFIG,
      allowPositionals: true,
      strict: true,
    });
    positionals = parsed.positionals;
    values = parsed.values as RawOptions;
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err), 'run `lowscramble --help`');
  }

  const global = readGlobals(values, ctx);
  const remote = global.host !== undefined;

  if (values.version === true) return { plan: { kind: 'version' }, global };

  const [command, ...rest] = positionals;

  if (values.help === true || command === undefined || command === 'help') {
    const topic = values.help === true ? command : rest[0];
    return { plan: { kind: 'help', ...(topic !== undefined ? { topic } : {}) }, global };
  }

  switch (command) {
    case 'status': {
      noExtra(rest, 0, 'lowscramble status [--json]');
      return { plan: { kind: 'status' }, global };
    }

    case 'login': {
      const email = arg(rest, 0, 'email', U.login);
      noExtra(rest, 1, U.login);
      if (!email.includes('@')) throw new UsageError(`"${email}" does not look like an email address`, `usage: ${U.login}`);
      return { plan: { kind: 'login', email }, global };
    }

    case 'logout': {
      noExtra(rest, 0, 'lowscramble logout');
      return { plan: { kind: 'logout' }, global };
    }

    case 'vault':
      return { plan: planVault(rest, values, global), global };

    case 'folder':
      return { plan: planFolder(rest, values, ctx, remote), global };

    case 'sync':
      return { plan: planSync(rest, values), global };

    case 'conflicts':
      return { plan: planConflicts(rest, values), global };

    case 'activity': {
      noExtra(rest, 0, U.activity);
      const limit =
        values.limit !== undefined ? parseIntOption(values.limit, '-n/--limit', 1, 10_000) : DEFAULT_ACTIVITY_LIMIT;
      return { plan: { kind: 'activity', limit }, global };
    }

    case 'settings':
      return { plan: planSettings(rest), global };

    case 'restore':
      return { plan: planRestore(rest, values), global };

    case 'verify':
      return { plan: planVerify(rest, values), global };

    case 'proof':
      return { plan: planProof(rest, values), global };

    default:
      throw new UsageError(`unknown command "${command}"`, 'run `lowscramble --help` for the command list');
  }
}

function planVault(rest: readonly string[], o: RawOptions, global: GlobalOptions): CommandPlan {
  const sub = rest[0];
  const args = rest.slice(1);
  switch (sub) {
    case undefined:
    case 'help':
      return { kind: 'help', topic: 'vault' };
    case 'list':
    case 'ls': {
      noExtra(args, 0, 'lowscramble vault list [--json]');
      return { kind: 'vault.list' };
    }
    case 'add':
    case 'create': {
      const name = arg(args, 0, 'name', U.vaultAdd);
      noExtra(args, 1, U.vaultAdd);
      const mode = parseMode(o.mode) ?? 'sync';
      return {
        kind: 'vault.add',
        name,
        mode,
        // ADR-0014: Scramble Cloud already encrypts everything end-to-end, so our own layer is
        // opt-in here exactly as it is in the GUI. Without this flag the CLI could only ever
        // create passphrase vaults, and a headless box could not make the default kind at all.
        extraEncryption: o['encrypt-with-passphrase'] === true,
        ...(o.remote !== undefined ? { scrambleRemotePath: o.remote } : {}),
      };
    }
    case 'rm':
    case 'remove':
    case 'delete': {
      const vaultId = arg(args, 0, 'vaultId', U.vaultRm);
      noExtra(args, 1, U.vaultRm);
      const deleteRemote = o['delete-remote'] === true;
      if (deleteRemote && global.json) {
        // The typed confirmation below is interactive by design; --json implies a script.
        throw new UsageError(
          '--delete-remote cannot be combined with --json',
          'destroying the cloud ciphertext requires an interactive typed confirmation.',
        );
      }
      return { kind: 'vault.rm', vaultId, deleteRemote };
    }
    case 'unlock': {
      const vaultId = arg(args, 0, 'vaultId', U.vaultUnlock);
      noExtra(args, 1, U.vaultUnlock);
      return { kind: 'vault.unlock', vaultId };
    }
    case 'lock': {
      const vaultId = arg(args, 0, 'vaultId', U.vaultLock);
      noExtra(args, 1, U.vaultLock);
      return { kind: 'vault.lock', vaultId };
    }
    default:
      throw new UsageError(`unknown "vault" subcommand "${sub}"`, 'expected: list | add | rm | unlock | lock');
  }
}

function planFolder(
  rest: readonly string[],
  o: RawOptions,
  ctx: ParseContext,
  remote: boolean,
): CommandPlan {
  const sub = rest[0];
  const args = rest.slice(1);
  switch (sub) {
    case undefined:
    case 'help':
      return { kind: 'help', topic: 'folder' };
    case 'add': {
      const vaultId = arg(args, 0, 'vaultId', U.folderAdd);
      const localPath = daemonPath(arg(args, 1, 'localPath', U.folderAdd), ctx, remote, U.folderAdd);
      noExtra(args, 2, U.folderAdd);
      const mode = parseMode(o.mode);
      return {
        kind: 'folder.add',
        vaultId,
        localPath,
        ...(o.remote !== undefined ? { remoteSubpath: o.remote } : {}),
        ...(mode !== undefined ? { mode } : {}),
      };
    }
    case 'list':
    case 'ls': {
      const vaultId = arg(args, 0, 'vaultId', U.folderList);
      noExtra(args, 1, U.folderList);
      return { kind: 'folder.list', vaultId };
    }
    case 'rm':
    case 'remove': {
      const vaultId = arg(args, 0, 'vaultId', U.folderRm);
      const pairId = arg(args, 1, 'pairId', U.folderRm);
      noExtra(args, 2, U.folderRm);
      return { kind: 'folder.rm', vaultId, pairId };
    }
    case 'priority': {
      const vaultId = arg(args, 0, 'vaultId', U.folderPriority);
      const pairId = arg(args, 1, 'pairId', U.folderPriority);
      const priority = arg(args, 2, 'first|normal|last', U.folderPriority);
      noExtra(args, 3, U.folderPriority);
      if (priority !== 'first' && priority !== 'normal' && priority !== 'last') {
        throw new UsageError(
          `priority must be "first", "normal" or "last", got "${priority}"`,
          `usage: ${U.folderPriority}`,
        );
      }
      return { kind: 'folder.priority', vaultId, pairId, priority };
    }
    default:
      throw new UsageError(
        `unknown "folder" subcommand "${sub ?? ''}"`,
        'expected: add | list | rm | priority',
      );
  }
}

function planSync(rest: readonly string[], o: RawOptions): CommandPlan {
  const sub = rest[0];
  const args = rest.slice(1);
  switch (sub) {
    case undefined:
    case 'help':
      return { kind: 'help', topic: 'sync' };
    case 'now': {
      const vaultId = arg(args, 0, 'vaultId', U.syncNow);
      noExtra(args, 2, U.syncNow);
      const pairId = args[1];
      return { kind: 'sync.now', vaultId, ...(pairId !== undefined ? { pairId } : {}) };
    }
    case 'cancel': {
      const vaultId = arg(args, 0, 'vaultId', U.syncCancel);
      noExtra(args, 2, U.syncCancel);
      const pairId = args[1];
      return { kind: 'sync.cancel', vaultId, ...(pairId !== undefined ? { pairId } : {}) };
    }
    case 'resync': {
      const vaultId = arg(args, 0, 'vaultId', U.syncResync);
      // Deliberately NOT optional: --resync rebuilds a baseline and is per-pair. Making it
      // vault-wide by accident would silently re-baseline every pair (ADR-0005).
      const pairId = arg(args, 1, 'pairId', U.syncResync);
      noExtra(args, 2, U.syncResync);
      return { kind: 'sync.resync', vaultId, pairId };
    }
    case 'decide': {
      const vaultId = arg(args, 0, 'vaultId', U.syncDecide);
      const pairId = arg(args, 1, 'pairId', U.syncDecide);
      noExtra(args, 2, U.syncDecide);
      if (o.choice === undefined) throw new UsageError('--choice is required', `usage: ${U.syncDecide}`);
      // Shape-checked here; whether THIS pair may take it is the daemon's call, and a choice the
      // daemon did not advertise comes back as `unsupported` rather than being obeyed.
      if (!QUOTA_CHOICES.includes(o.choice as QuotaChoice)) {
        throw new UsageError(
          `--choice must be one of: ${QUOTA_CHOICES.join(', ')}, got "${o.choice}"`,
          `usage: ${U.syncDecide}`,
        );
      }
      return { kind: 'sync.decide', vaultId, pairId, choice: o.choice as QuotaChoice };
    }
    case 'unstage': {
      const vaultId = arg(args, 0, 'vaultId', U.syncUnstage);
      const pairId = arg(args, 1, 'pairId', U.syncUnstage);
      noExtra(args, 2, U.syncUnstage);
      return { kind: 'sync.unstage', vaultId, pairId };
    }
    default:
      throw new UsageError(
        `unknown "sync" subcommand "${sub ?? ''}"`,
        'expected: now | cancel | resync | decide | unstage',
      );
  }
}

const QUOTA_CHOICES: readonly QuotaChoice[] = ['wait', 'today-only', 'daily', 'dismiss'];

function planConflicts(rest: readonly string[], o: RawOptions): CommandPlan {
  if (rest[0] === 'resolve') {
    const args = rest.slice(1);
    const vaultId = arg(args, 0, 'vaultId', U.conflictResolve);
    const pairId = arg(args, 1, 'pairId', U.conflictResolve);
    const path = arg(args, 2, 'path', U.conflictResolve);
    noExtra(args, 3, U.conflictResolve);
    if (o.keep === undefined) {
      throw new UsageError('--keep is required', `usage: ${U.conflictResolve}`);
    }
    if (o.keep !== 'local' && o.keep !== 'remote') {
      throw new UsageError(`--keep must be "local" or "remote", got "${o.keep}"`, `usage: ${U.conflictResolve}`);
    }
    return { kind: 'conflict.resolve', vaultId, pairId, path, keep: o.keep };
  }
  noExtra(rest, 1, U.conflicts);
  const vaultId = rest[0];
  return { kind: 'conflict.list', ...(vaultId !== undefined ? { vaultId } : {}) };
}

function planSettings(rest: readonly string[]): CommandPlan {
  const sub = rest[0];
  const args = rest.slice(1);
  switch (sub) {
    case undefined:
    case 'help':
      return { kind: 'help', topic: 'settings' };
    case 'get':
    case 'list': {
      noExtra(args, 0, 'lowscramble settings get [--json]');
      return { kind: 'settings.get' };
    }
    case 'set': {
      const key = arg(args, 0, 'key', U.settingsSet);
      const value = arg(args, 1, 'value', U.settingsSet);
      noExtra(args, 2, U.settingsSet);
      return { kind: 'settings.set', patch: parseSettingsPatch(key, value) };
    }
    default:
      throw new UsageError(`unknown "settings" subcommand "${sub}"`, 'expected: get | set');
  }
}

function planVerify(rest: readonly string[], o: RawOptions): CommandPlan {
  const usage = 'lowscramble verify <machine> (--passphrase-file <path> | --passphrase-from <host:path>) [--subset 1/20] [--sample /etc] [--tmp <dir>]';
  const machine = arg(rest, 0, 'machine', usage);
  noExtra(rest, 1, usage);
  const repo = o.repo ?? `machine-backups/${/-(linux|windows|nas)$/.test(machine) ? machine : `${machine}-linux`}`;
  if (!/^machine-backups\/[a-z0-9][a-z0-9_-]{0,63}$/.test(repo)) throw new UsageError(`"${repo}" is not a machine-backups/<name> repository path`, `usage: ${usage}`);
  const subset = o.subset ?? '1/50';
  const m = /^(\d{1,4})\/(\d{1,4})$/.exec(subset);
  if (m === null || Number(m[1]) < 1 || Number(m[1]) > Number(m[2]) || Number(m[2]) > 256) throw new UsageError('--subset must look like K/N with 1 <= K <= N <= 256 (restic limit), e.g. 3/50', `usage: ${usage}`);
  if ((o['passphrase-file'] === undefined) === (o['passphrase-from'] === undefined)) {
    throw new UsageError('give the repository passphrase exactly one way: --passphrase-file <path> or --passphrase-from <host:path>', 'it is read from there and never printed or passed as an argument');
  }
  const from = o['passphrase-from'];
  if (from !== undefined && !/^[A-Za-z0-9_.@-]{1,64}:[A-Za-z0-9_.~\/-]{1,200}$/.test(from)) throw new UsageError('--passphrase-from must look like host:path');
  const record = parseRecord(o);
  const samples = o.sample ?? ['/etc'];
  for (const sp of samples) if (!/^\/[A-Za-z0-9_.\/-]{1,200}$/.test(sp) || sp.split('/').includes('..')) throw new UsageError(`--sample "${sp}" must be a plain absolute path`);
  return {
    kind: 'verify',
    machine,
    repo,
    subset,
    samples,
    ...(o['passphrase-file'] !== undefined ? { passphraseFile: o['passphrase-file'] } : {}),
    ...(from !== undefined ? { passphraseFrom: from } : {}),
    ...(o.tmp !== undefined ? { tmpDir: o.tmp } : {}),
    ...(record !== undefined ? { record } : {}),
  };
}

const PROOF_USAGE =
  'lowscramble proof <machineId> --tier readable|restored|booted|drilled (--pass --snapshot <id> | --fail) --message "<one line>" [--reporter <name>]';
const MACHINE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

function parseRecord(o: RawOptions): VerifyPlan['record'] {
  if (o.record === undefined) {
    if (o['record-to'] !== undefined) throw new UsageError('--record-to needs --record <machineId>', 'usage: lowscramble verify ... --record <machineId> [--record-to <tailnet-ip>[:port]]');
    return undefined;
  }
  if (!MACHINE_ID.test(o.record)) throw new UsageError(`"${o.record}" is not a machine id`, 'it is the id shown by `lowscramble status`');
  const to = o['record-to'];
  if (to === undefined) return { machineId: o.record };
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(to);
  const port = m?.[2] === undefined ? undefined : Number(m[2]);
  if (m === null || (port !== undefined && (port < 1 || port > 65535))) {
    throw new UsageError('--record-to must be a tailnet IPv4 address, optionally :port', 'e.g. --record-to 100.80.0.42');
  }
  return { machineId: o.record, host: m[1] as string, ...(port !== undefined ? { port } : {}) };
}

function planProof(rest: readonly string[], o: RawOptions): CommandPlan {
  const machineId = arg(rest, 0, 'machineId', PROOF_USAGE);
  noExtra(rest, 1, PROOF_USAGE);
  if (!MACHINE_ID.test(machineId)) throw new UsageError(`"${machineId}" is not a machine id`, 'it is the id shown by `lowscramble status`');
  const tier = o.tier;
  if (tier !== 'readable' && tier !== 'restored' && tier !== 'booted' && tier !== 'drilled') {
    throw new UsageError('--tier must be readable, restored, booted or drilled', `usage: ${PROOF_USAGE}`);
  }
  if ((o.pass === true) === (o.fail === true)) throw new UsageError('say exactly one of --pass or --fail', `usage: ${PROOF_USAGE}`);
  const ok = o.pass === true;
  if (ok && (o.snapshot === undefined || !/^[0-9a-f]{8,64}$/.test(o.snapshot))) {
    throw new UsageError('--pass needs --snapshot <id> (8–64 hex characters): a proof is about ONE restore point', `usage: ${PROOF_USAGE}`);
  }
  if (o.message === undefined || o.message.trim() === '') throw new UsageError('--message is required', `usage: ${PROOF_USAGE}`);
  return {
    kind: 'proof',
    machineId,
    tier,
    ok,
    message: o.message,
    ...(o.snapshot !== undefined ? { snapshotId: o.snapshot } : {}),
    ...(o.reporter !== undefined ? { reporter: o.reporter } : {}),
  };
}

const RESTORE_TARGET = /^(local|([A-Za-z0-9_.-]{1,32}@)?[A-Za-z0-9_.:-]{1,253})$/;

function planRestore(rest: readonly string[], o: RawOptions): CommandPlan {
  const machine = arg(rest, 0, 'machine', U.restore);
  noExtra(rest, 1, U.restore);
  const to = o.to;
  if (to === undefined || !RESTORE_TARGET.test(to)) {
    throw new UsageError('--to is required: "local" or [user@]host of the machine being restored (booted into a rescue system)', `usage: ${U.restore}`);
  }
  const disk = o.disk;
  if (disk === undefined || !/^\/dev\/[A-Za-z0-9_.-]{1,64}$/.test(disk)) {
    throw new UsageError('--disk is required: the WHOLE disk to rebuild on the target, e.g. /dev/sda', `usage: ${U.restore}`);
  }
  const repo = o.repo ?? `machine-backups/${/-(linux|windows|nas)$/.test(machine) ? machine : `${machine}-linux`}`;
  if (!/^machine-backups\/[a-z0-9][a-z0-9_-]{0,63}$/.test(repo)) {
    throw new UsageError(`"${repo}" is not a machine-backups/<name> repository path`, `usage: ${U.restore}`);
  }
  const snapshot = o.snapshot ?? 'latest';
  if (snapshot !== 'latest' && !/^[0-9a-f]{8,64}$/.test(snapshot)) {
    throw new UsageError('--snapshot must be "latest" or a hex snapshot id', `usage: ${U.restore}`);
  }
  if ((o['passphrase-file'] === undefined) === (o['passphrase-from'] === undefined)) {
    throw new UsageError(
      'give the repository passphrase exactly one way: --passphrase-file <path> or --passphrase-from <host:path>',
      'the passphrase is read from there and never printed; it cannot be passed as an argument',
    );
  }
  const from = o['passphrase-from'];
  if (from !== undefined && !/^[A-Za-z0-9_.@-]{1,64}:[A-Za-z0-9_.~\/-]{1,200}$/.test(from)) {
    throw new UsageError('--passphrase-from must look like host:path (e.g. a headless Linux server:.config/scramblesync/escrow/x.env)');
  }
  const yesErase = o['yes-erase'];
  if (yesErase !== undefined && yesErase !== disk) {
    throw new UsageError(`--yes-erase must repeat the disk exactly (${disk}), got "${yesErase}"`, 'this is the guard that stops a typo from erasing the wrong disk');
  }
  const sourceDisk = o['source-disk'];
  return {
    kind: 'restore',
    machine,
    repo,
    to,
    snapshot,
    disk,
    ...(sourceDisk !== undefined ? { sourceDisk } : {}),
    ...(o['passphrase-file'] !== undefined ? { passphraseFile: o['passphrase-file'] } : {}),
    ...(from !== undefined ? { passphraseFrom: from } : {}),
    sudo: o.sudo === true,
    reboot: o['no-reboot'] !== true,
    includes: o.include ?? [],
    ...(yesErase !== undefined ? { yesErase } : {}),
  };
}
