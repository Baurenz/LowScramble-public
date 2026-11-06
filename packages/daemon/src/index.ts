/**
 * @lowscramble/daemon — the headless engine.
 *
 * Runs as a systemd user service on the server (see `systemd/scramblesync.service`) and, on
 * desktop, as a child of the Electron app. Hosts the control API (Unix socket by default, plus an
 * optional Tailscale-bound TCP listener — ADR-0004/0007) and supervises the Scramble bridge,
 * rclone, and the sync engine through `@lowscramble/core`.
 *
 * This file is the process wrapper only: flags, logging, signals, and the two crash handlers.
 * Everything that is actually the daemon lives in `daemon.ts`.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configPaths, configRoot } from '@lowscramble/core';
import { DaemonUsageError, parseDaemonArgs, resolveControlToken, USAGE } from './config.js';
import { Daemon } from './daemon.js';
import { Logger } from './logging.js';
import { DAEMON_BUILD, DAEMON_VERSION } from './version.js';

export { Daemon } from './daemon.js';
export { createControlHandler, CONTROL_OPS } from './handler.js';
export type { DaemonPorts } from './ports.js';
export { Logger, nullLogger } from './logging.js';
export { parseDaemonArgs, resolveControlToken } from './config.js';
export { DAEMON_BUILD, DAEMON_VERSION } from './version.js';

/** Grace period for an orderly shutdown before the process exits regardless. */
const SHUTDOWN_TIMEOUT_MS = 20_000;

async function main(argv: readonly string[]): Promise<number> {
  let config;
  try {
    config = parseDaemonArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  if (config.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (config.version) {
    // The bare version stays on the FIRST line, alone, because that is what anything already
    // parsing this output reads. The build stamp is additive on a second line — with every
    // workspace now sharing one version number, it is the only way to tell two 0.3.0 daemons
    // apart, which is exactly the situation a tailnet of machines produces.
    process.stdout.write(`${DAEMON_VERSION}\n`);
    process.stdout.write(
      DAEMON_BUILD === undefined
        ? 'built: unstamped (no build-stamp.json — this artefact was not produced by `npm run build`)\n'
        : `built ${DAEMON_BUILD.builtAt} from ${DAEMON_BUILD.commit}${
            DAEMON_BUILD.dirty === true ? ' (uncommitted changes)' : ''
          }\n`,
    );
    return 0;
  }

  const root = config.configDir ?? configRoot();
  const logger = new Logger({ dir: configPaths(root).logs, level: config.logLevel });

  let token: string | undefined;
  try {
    token = resolveControlToken(config);
  } catch (err) {
    logger.error('could not read the control token', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 2;
  }
  if (config.tailscale && token === undefined) {
    logger.error(
      '--tailscale requires a bearer token (ADR-0007): supply it with --token-file, ' +
        '$SCRAMBLESYNC_TOKEN_FILE, a systemd credential named control-token, or $SCRAMBLESYNC_TOKEN',
    );
    return 2;
  }
  // Registered before anything else runs: from here on, the token can never appear in a log line
  // even if some future error message stringifies a request header.
  if (token !== undefined) logger.addSecret(token);

  // A bug in one vault's job must not kill the daemon. Both handlers log and keep serving; the
  // process only exits for a signal or a failure to start.
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled promise rejection', { error: describeError(reason) });
  });
  process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { error: describeError(err) });
  });

  // The daemon and its shutdown plumbing are declared BEFORE `Daemon.start()` so the signal
  // handlers can be installed first. `#boot()` spawns `scramble-cli webdav` and `rclone rcd` (both
  // detached) before it returns; a Ctrl-C / SIGTERM during that window with no handler installed
  // falls through to Node's default disposition, which terminates this process and orphans those
  // children — an orphaned `rclone rcd` keeps env-injected vault passwords resident in a process
  // nobody owns.
  let daemon: Daemon | undefined;
  let shuttingDown = false;
  let signalDuringBoot: NodeJS.Signals | undefined;

  /** Last resort: `stop()` cannot run inside a synchronous exit, so kill-tree what is still alive. */
  const forceExit = (code: number): never => {
    try {
      daemon?.killChildrenNow();
    } catch {
      /* best effort */
    }
    logger.close();
    process.exit(code);
  };

  const runShutdown = (): void => {
    const timer = setTimeout(() => {
      logger.error('shutdown timed out — exiting anyway');
      forceExit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref?.();
    void (daemon?.stop() ?? Promise.resolve())
      .catch((err: unknown) => logger.error('shutdown failed', { error: describeError(err) }))
      .finally(() => {
        clearTimeout(timer);
        logger.close();
        process.exit(0);
      });
  };

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      logger.warn('second signal received — exiting immediately', { signal });
      forceExit(1);
    }
    shuttingDown = true;
    logger.info('signal received', { signal });
    if (daemon === undefined) {
      // A signal arrived mid-boot. We cannot interrupt the in-flight `Daemon.start()`, but a
      // handler now exists, so the children are no longer orphaned by a default-disposition kill;
      // once `start()` returns we run the orderly shutdown below.
      signalDuringBoot = signal;
      return;
    }
    runShutdown();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // systemd sends SIGHUP on `systemctl --user reload`; treat it as "re-read nothing, stay alive"
  // rather than the default (terminate).
  process.on('SIGHUP', () => logger.info('SIGHUP ignored — the daemon re-reads settings on demand'));

  try {
    daemon = await Daemon.start({
      config,
      logger,
      ...(token !== undefined ? { token } : {}),
      // A `daemon.shutdown` control request drains in the background and, once fully torn down,
      // asks to exit here — reusing the exact same shutdown-timeout/kill-tree safety net a real
      // signal gets, rather than `Daemon` reaching for `process.exit` itself (see its module doc:
      // "This file is the process wrapper only").
      onRequestExit: () => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info('graceful shutdown drain complete — exiting');
        runShutdown();
      },
    });
  } catch (err) {
    logger.error('the daemon failed to start', { error: describeError(err) });
    // `Daemon.start()` has already stopped anything it managed to start, but a half-initialised
    // child (or a timer inside a dependency) can still hold the event loop open — which would turn
    // "the daemon failed to start" into "the daemon hangs forever". Exit deliberately, kill-treeing
    // any child that outlived the failed start.
    forceExit(1);
  }

  // On ANY exit — a hard `process.exit()` anywhere, an unhandled fault — synchronously reap the
  // children so a decrypted vault password never lingers in a process nobody owns.
  process.on('exit', () => {
    try {
      daemon?.killChildrenNow();
    } catch {
      /* best effort */
    }
  });

  if (signalDuringBoot !== undefined) {
    // A signal landed while `start()` was still running: its children exist and are wired, so stop
    // them cleanly rather than leaking them.
    logger.info('signal received during startup — shutting down', { signal: signalDuringBoot });
    runShutdown();
  }

  // Resolve only when the daemon stops: `main` is what keeps the process alive.
  return new Promise<number>(() => undefined);
}

function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

const entry = process.argv[1];
/**
 * "Was this file started directly?" Compared on REAL paths: `import.meta.url` is always the resolved
 * path, while `process.argv[1]` keeps whatever the launcher gave it — a symlinked checkout
 * (homeserver: `~/git -> /mnt/ssd/...`) or a `..` segment (`systemd/launch.sh` passes
 * `<dir>/../dist/index.js`) made the two differ, so the daemon exited 0 without a word and
 * systemd reported "inactive (dead)". A plain URL comparison stays as the fallback.
 */
function startedDirectly(argv1: string | undefined): boolean {
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(argv1).href;
  }
}
const isEntrypoint = startedDirectly(entry);

/**
 * A daemon started from a directory it cannot read (an elevated child of a GUI launched from a
 * network/mapped/deleted folder, a Task Scheduler start with an odd cwd) fails EVERY child process
 * that calls `process.cwd()` — observed 2026-11-06: `scramble-cli login` died with
 * `node:internal/bootstrap/switches/does_own_process_state:142` and the UI called it "not
 * authorised". Only moves when the current directory is actually unusable, so relative flags keep
 * their meaning in every working setup.
 */
function ensureUsableCwd(): void {
  try {
    process.cwd();
  } catch {
    try {
      process.chdir(homedir());
    } catch {
      /* nothing better to try — the per-child cwd in session.ts still covers the CLI */
    }
  }
}

if (isEntrypoint) {
  ensureUsableCwd();
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`lowscramble-daemon: fatal: ${describeError(err)}\n`);
      process.exitCode = 1;
    });
}
