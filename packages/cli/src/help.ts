/**
 * Help text. Pure string building — `renderHelp` is what `--help`, `help <topic>` and every
 * bare-subcommand invocation prints.
 */
import type { Colors } from './colors.js';
import { DEFAULT_ACTIVITY_LIMIT, settingsKeyNames } from './args.js';
import { UsageError } from './errors.js';

const GENERAL = (c: Colors): string =>
  [
    `${c.bold('lowscramble')} — control the LowScramble sync daemon`,
    '',
    c.bold('USAGE'),
    '  lowscramble <command> [subcommand] [args] [options]',
    '',
    c.bold('COMMANDS'),
    '  status                                       daemon, bridge, rclone and vault overview',
    '  login <email>                                authenticate to Scramble Cloud (prompts, incl. 2FA)',
    '  logout                                       drop the Scramble session on the daemon',
    '  vault list                                   list configured vaults',
    '  vault add <name> [--mode sync|backup]        create a vault (prompts for its passphrase)',
    '  vault rm <id> [--delete-remote]              remove a vault; optionally destroy its ciphertext',
    '  vault unlock <id> | vault lock <id>          load / drop the vault key in the running engine',
    '  folder add <vaultId> <localPath>             map a local folder into a vault',
    '  folder list <vaultId> | folder rm <vaultId> <pairId>',
    '  folder priority <vaultId> <pairId> first|normal|last',
    '  sync now <vaultId> [pairId]                  run sync now (-f to follow live progress)',
    '  sync cancel <vaultId> [pairId]               cancel running jobs',
    '  sync resync <vaultId> <pairId>               rebuild the bisync baseline (--resync)',
    '  sync decide <vaultId> <pairId> --choice ...  answer an upload-allowance hold',
    '  sync unstage <vaultId> <pairId>              stop sending a folder in daily parts',
    '  conflicts [vaultId]                          list unresolved conflicts (both sides are kept)',
    '  conflicts resolve <vaultId> <pairId> <path> --keep local|remote',
    `  activity [-n ${DEFAULT_ACTIVITY_LIMIT}] [-f]                          recent activity; -f follows the live event stream`,
    '  settings get | settings set <key> <value>    device settings',
    '  verify <machine> --passphrase-file <path>      prove a machine\'s restore points are readable + intact (restic check slice + sample restore)',
    '      add --record [--record-to <tailnet-ip>[:port]] to put the result on the machine card',
    '  proof <machine> --tier <readable|restored|booted|drilled> --pass|--fail --message <text> [--snapshot <id>]',
    '                                                 record a test you ran yourself (a boot, a drill) on the machine card',
    '  restore <machine> --to <host> --disk /dev/sda  rebuild a whole machine from a restore point (see `restore --help`)',
    '',
    c.bold('GLOBAL OPTIONS'),
    '  --json                 machine-readable output (newline-delimited JSON when following)',
    '  --host <tailscale-ip>  reach a daemon on another tailnet device (100.64.0.0/10 only)',
    '  --port <n>             port for --host (default 47433)',
    '  -f, --follow           stream live events instead of returning immediately',
    `  -n, --limit <n>        number of activity entries (default ${DEFAULT_ACTIVITY_LIMIT})`,
    '  -y, --yes              skip the confirmation prompt on removals (never on --delete-remote)',
    '  --color / --no-color   force colour on/off (default: on when stdout is a TTY and $NO_COLOR is unset)',
    '  -h, --help             this help; `lowscramble <command> --help` for a topic',
    '  -V, --version          print the CLI version',
    '',
    c.bold('ENVIRONMENT'),
    '  SCRAMBLESYNC_TOKEN     bearer token for --host. A token is NEVER accepted as an argument',
    '                         (argv is world-readable); export it or let the CLI prompt for it.',
    '  SCRAMBLESYNC_HOST      default for --host',
    '  SCRAMBLESYNC_PORT      default for --port',
    '  NO_COLOR               disable colour',
    '',
    c.bold('EXIT CODES'),
    '  0  success',
    '  1  the operation failed',
    '  2  usage error',
    '  3  the daemon could not be reached',
  ].join('\n');

const conflictsHelp = (c: Colors): string =>
  [
    c.bold('lowscramble conflicts') + ' — files changed on both sides since the last run.',
    '',
    `  ${c.dim('The engine never picks a winner (ADR-0005): both versions are preserved on disk and')}`,
    `  ${c.dim('in the cloud until you choose. Nothing is ever silently overwritten.')}`,
    '',
    '  conflicts [vaultId] [--json]',
    '  conflicts resolve <vaultId> <pairId> <path> --keep local|remote',
    "      <path> is relative to the pair's local root, exactly as printed by `conflicts`.",
    '',
    `  ${c.dim('Exit code 1 when any conflict is listed, so a cron wrapper can alert on it.')}`,
  ].join('\n');

const RESTORE_HELP = (c: Colors): string =>
  [
    `${c.bold('lowscramble restore')} — rebuild a whole machine from one of its restore points`,
    '',
    c.bold('USAGE'),
    '  lowscramble restore <machine> --to <local|[user@]host> --disk /dev/sda',
    '      [--snapshot latest|<id>] (--passphrase-file <path> | --passphrase-from <host:path>)',
    '      [--yes-erase /dev/sda] [--sudo] [--no-reboot] [--source-disk sda] [--repo machine-backups/<name>]',
    '',
    c.bold('WHAT IT DOES'),
    '  The machine being restored (the TARGET) must be booted into a rescue/live system — never its own',
    '  installed one. This command opens a tunnel from THIS machine\'s signed-in Scramble bridge to the',
    '  target, so the target needs no login. It then ERASES the named disk, recreates the partition table,',
    '  boot code, boot partitions and filesystems (original UUIDs) from the restore point, restores every',
    '  file, and reboots into the result. Needs this machine\'s daemon running and signed in.',
    '',
    c.bold('SAFE BY DEFAULT'),
    '  Without --yes-erase it only PRINTS the plan and touches nothing. --yes-erase must repeat the disk',
    '  exactly. The passphrase is read from the file/host you name and is never printed or put in argv.',
    '  If the daemon here uses the encrypted-file keystore, export SCRAMBLESYNC_KEYSTORE_PASSPHRASE.',
  ].join('\n');

const TOPICS: Record<string, (c: Colors) => string> = {
  restore: RESTORE_HELP,
  vault: (c) =>
    [
      c.bold('lowscramble vault') + ' — a vault is the crypto/keying unit: one client-side-encrypted',
      'remote over a path inside your Scramble account. Each vault has its own key.',
      '',
      '  vault list [--json]',
      '  vault add <name> [--mode sync|backup] [--remote <path-in-scramble>]',
      '      Prompts twice for the vault passphrase. --mode sets the DEFAULT mode for folder',
      '      pairs added later; each pair can still override it.',
      '  vault rm <vaultId> [--delete-remote] [-y]',
      `      ${c.yellow('--delete-remote destroys the ciphertext in Scramble Cloud.')} It requires typing`,
      '      the vault id to confirm, on a TTY — it cannot be scripted.',
      '  vault unlock <vaultId>   prompts for the passphrase and loads the key into the engine',
      '  vault lock <vaultId>     drops the key; the vault becomes ciphertext-only until unlocked',
    ].join('\n'),
  folder: (c) =>
    [
      c.bold('lowscramble folder') + ' — a folder pair is the unit of sync work. One vault holds many.',
      '',
      '  folder add <vaultId> <localPath> [--remote <subpath>] [--mode sync|backup]',
      '      <localPath> is a path on the DAEMON\'s filesystem. Relative paths are resolved',
      '      against your cwd only for a local daemon; with --host you must pass an absolute path.',
      `      ${c.cyan('sync')}   two-way (rclone bisync) — deleting locally deletes in the cloud.`,
      `      ${c.blue('backup')} one-way local→cloud — a local delete moves the cloud copy to the vault trash.`,
      '      Omitting --mode inherits the vault default.',
      '  folder list <vaultId> [--json]',
      '  folder rm <vaultId> <pairId> [-y]',
      '  folder priority <vaultId> <pairId> first|normal|last',
      '      Which folders get the daily upload allowance first when several are waiting.',
      `      ${c.dim('An ordering, not a reservation: it never interrupts a folder already running.')}`,
    ].join('\n'),
  sync: (c) =>
    [
      c.bold('lowscramble sync'),
      '',
      '  sync now <vaultId> [pairId] [-f]',
      '      Queues every enabled pair of the vault, or just one pair. -f follows live progress',
      '      and exits non-zero if a job ends in error or conflict.',
      '  sync cancel <vaultId> [pairId]',
      '  sync resync <vaultId> <pairId>',
      '      Rebuilds the bisync baseline. Needed on first run and after a safety abort.',
      `      ${c.dim('This never resolves a conflict for you — it re-establishes the comparison point.')}`,
      '  sync decide <vaultId> <pairId> --choice wait|today-only|daily|dismiss',
      '      Answers a folder held because it would not fit in the daily upload allowance.',
      `      ${c.cyan('wait')}        pause until the rolling window frees up, then run unattended.`,
      `      ${c.cyan('today-only')}  one run capped at what is left of today, then ask again.`,
      `      ${c.cyan('daily')}       a capped run every day until the folder is fully uploaded.`,
      `      ${c.dim('The daemon decides which of these THIS folder may take; anything else is refused,')}`,
      `      ${c.dim('not obeyed. A two-way folder is never offered today-only or daily, because a')}`,
      `      ${c.dim('capped bisync destroys its baseline. Run status --json to see a hold’s choices.')}`,
      '  sync unstage <vaultId> <pairId>',
      '      Ends a standing "daily" arrangement. The folder still does not fit in one day, so the',
      '      question comes back -- that is the point. It does not pause the folder.',
    ].join('\n'),
  conflicts: conflictsHelp,
  conflict: conflictsHelp,
  activity: (c) =>
    [
      c.bold('lowscramble activity') + ' — the daemon\'s rolling activity log.',
      '',
      `  activity [-n ${DEFAULT_ACTIVITY_LIMIT}]        print the most recent entries`,
      '  activity -f              print them, then follow the live event stream until Ctrl-C',
      `  activity -f --json       ${c.dim('newline-delimited JSON events, one per line — for scripts')}`,
    ].join('\n'),
  settings: (c) =>
    [
      c.bold('lowscramble settings') + ' — device-local settings (never synced to other devices).',
      '',
      '  settings get [--json]',
      `  settings set <key> <value>   keys: ${settingsKeyNames().join(', ')}`,
      '',
      '  bandwidthKiBps    a positive integer, or one of none/unlimited/off to remove the limit',
      '  autoSyncEnabled   true|false — off means "manual `sync now` only"',
      '  launchAtLogin     true|false — desktop GUI only; the daemon has its own systemd unit',
      "  dailyUploadPercent  5-100 — how much of the account's daily upload cap a PLANNED run may",
      `      ${c.dim("reach. Default 80. The rest is left alone on purpose: another device, or Scramble's")}`,
      `      ${c.dim('own apps, spend the same account-wide allowance without this daemon seeing it.')}`,
      `  ${c.dim('Global (synced) settings are owned by the daemon and are shown, not set, here.')}`,
    ].join('\n'),
  status: (c) =>
    [
      c.bold('lowscramble status') + ' — one screen: daemon health, Scramble session, the WebDAV',
      'bridge, the rclone process, and every vault with its folder count, conflicts and last sync.',
      '',
      '  status [--json]',
      `  ${c.dim('--json emits the full DaemonStatus object from the control API, unmodified.')}`,
      `  ${c.dim('Exit code 1 when the daemon is degraded or logged out — safe to use as a health check.')}`,
    ].join('\n'),
  logout: (c) =>
    [
      c.bold('lowscramble logout') + ' — drops the Scramble session on the daemon.',
      '',
      `  ${c.dim('Vault keys are unaffected; unlocked vaults stay unlocked but cannot reach the cloud.')}`,
    ].join('\n'),
  login: (c) =>
    [
      c.bold('lowscramble login <email>'),
      '',
      '  Prompts for your Scramble password with echo disabled, then for a 2FA code if the',
      '  account requires one. Neither is ever passed as an argument or written to a log.',
      `  ${c.dim('Non-interactive use: pipe the password (and the 2FA code, on a second line) into stdin.')}`,
    ].join('\n'),
};

export function renderHelp(topic: string | undefined, colors: Colors): string {
  if (topic === undefined) return GENERAL(colors);
  const render = TOPICS[topic];
  if (render === undefined) {
    throw new UsageError(
      `no help topic "${topic}"`,
      `topics: ${Object.keys(TOPICS).sort().join(', ')} — or run \`lowscramble --help\``,
    );
  }
  return render(colors);
}
