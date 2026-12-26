/**
 * Owns a LOCAL daemon child process — the desktop-user counterpart to the systemd `--user` unit.
 *
 * When the connection mode is `local`, this app should behave like the Synology Drive Client:
 * launch and own a daemon syncing THIS machine's own folders, not just remote-control one running
 * elsewhere. `@lowscramble/core`'s `SupervisedProcess` (spawn, health check, backoff, kill-tree on
 * both POSIX and Windows) is the exact primitive `packages/core/src/transport/BridgeSupervisor.ts`
 * already uses for the Scramble bridge — this reuses it rather than half-reimplementing it here.
 *
 * **Packaged builds carry their own daemon** (`@lowscramble/daemon` is a production dependency of
 * this package, so electron-builder collects it into `app.asar/node_modules/`). That is what makes
 * the installed app a real product rather than a viewer for a daemon someone started by hand — and
 * it is what removes the dev console window from the user's desktop. See {@link daemonEntryPath}
 * for the one constraint that makes it work.
 *
 * No secrets pass through here: a purely local (no `--tailscale`) daemon needs no bearer token
 * (ADR-0007), and `defaultBackend()` in `@lowscramble/core`'s secrets factory already resolves to
 * `os-keychain` on every non-Linux platform with no passphrase or bootstrap flag required.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { ControlClient } from '@lowscramble/ipc';
import { process as coreProcess } from '@lowscramble/core';

/**
 * A GUI-owned daemon always runs its Scramble bridge against a DEDICATED state dir (its own login),
 * never the machine's default `~/.scramble-cli` — a desktop is exactly where a user may also run a
 * manual `scramble-cli webdav` mount, and ADR-0011 forbids two bridges sharing one state dir. Under
 * this dir the daemon picks its own free bridge port too, so it never fights the mount's :1900.
 */
function scrambleHomeDir(): string {
  return join(app.getPath('userData'), 'scramble-home');
}

/**
 * The daemon's entry script — bundled inside the app when packaged, the monorepo's build in dev.
 *
 * `app.getAppPath()` is `<resources>\app.asar` when packaged and `<resources>\app` with asar off,
 * so one expression covers both. electron-builder collects production `dependencies` into
 * `app.asar/node_modules/` regardless of the `files:` globs, which is why adding
 * `@lowscramble/daemon` to the desktop package's `dependencies` is the whole packaging change.
 *
 * **The child resolves its own imports (`@lowscramble/core`, `@lowscramble/ipc`, `@noble/*`, the
 * asar-unpacked `@napi-rs/keyring`) only because it is `electron.exe` under
 * `ELECTRON_RUN_AS_NODE=1`.** A system `node.exe` cannot read an asar and ENOENTs on every one of
 * them. Anything that changes how this child is spawned must preserve that.
 *
 * `SCRAMBLESYNC_DAEMON_ENTRY` overrides both, so a one-line daemon fix can be tested against an
 * installed app without a repackage-and-reinstall — on a project whose product IS the daemon.
 */
function daemonEntryPath(): string | undefined {
  const override = process.env['SCRAMBLESYNC_DAEMON_ENTRY']?.trim();
  if (override !== undefined && override !== '') {
    return existsSync(override) ? override : undefined;
  }
  const path = app.isPackaged
    ? join(app.getAppPath(), 'node_modules', '@lowscramble', 'daemon', 'dist', 'index.js')
    : join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'daemon', 'dist', 'index.js');
  return existsSync(path) ? path : undefined;
}

/**
 * Is *something* already answering the local control socket? `ControlClient.health()` has no
 * connect timeout of its own (a known gap in `@lowscramble/ipc`, out of scope to fix here — see
 * the connection-form work earlier), so every probe from this module races its own timeout rather
 * than risking an indefinite hang against a stale socket file.
 */
async function probeLocal(timeoutMs: number): Promise<boolean> {
  return Promise.race([
    new ControlClient().health().catch(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

export class LocalDaemonSupervisor {
  #proc: InstanceType<typeof coreProcess.SupervisedProcess> | undefined;
  /** True only when *we* spawned the running daemon — `stop()` must never kill one we don't own. */
  #owns = false;
  /** Serialises concurrent `start()` calls — the device switcher can invoke it on every local switch. */
  #starting: Promise<boolean> | undefined;

  /**
   * Start (or adopt) a local daemon. Returns whether local mode has a daemon behind it now —
   * either one we just launched, or one already running (systemd on Linux; a manual test run).
   *
   * Serialised behind an in-flight promise: without it, a second `start()` during the probe/spawn
   * window (a crash+backoff gap, or the seconds a fresh daemon takes to bind its socket) could
   * spawn a SECOND daemon while the first is still supervised — two `scramble-cli webdav` bridges
   * over one client state dir, which ADR-0011 documents as silent data loss.
   */
  start(): Promise<boolean> {
    if (this.#starting) return this.#starting;
    this.#starting = this.#doStart().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #doStart(): Promise<boolean> {
    if (await probeLocal(1_500)) return true; // already up — not ours to own or duplicate
    // We already own a live supervisor from an earlier start — don't spawn a second.
    if (this.#owns && this.#proc) return true;

    const entry = daemonEntryPath();
    if (entry === undefined) return false;

    // Electron's own binary can run a plain Node script when this env var is set, so a local
    // daemon never depends on a system Node being installed or on PATH.
    const proc = new coreProcess.SupervisedProcess({
      command: process.execPath,
      args: [entry],
      name: 'lowscramble-daemon (local)',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        // Isolate this daemon's Scramble bridge from any manual mount bridge on the machine (ADR-0011).
        SCRAMBLESYNC_SCRAMBLE_HOME: scrambleHomeDir(),
        // `defaultBackend()` treats Linux as headless (`encrypted-file`, passphrase via systemd
        // credential) — right for the `scramblesync` unit, wrong for a daemon a desktop session
        // owns: it died at start with "No keystore passphrase available". A GUI-owned daemon uses
        // the OS keychain on Linux exactly as it does on Windows/macOS; an explicit override wins.
        SCRAMBLESYNC_SECRET_BACKEND: process.env['SCRAMBLESYNC_SECRET_BACKEND'] ?? 'os-keychain',
      },
      healthCheck: () => probeLocal(5_000),
      // The daemon binds its control socket only after the bridge and rclone came up (20 s + 15 s at
      // worst, minutes on a machine that is out of memory). With the default policy the child was
      // killed ~20 s after every start, so on a loaded machine it never came up at all.
      startupBudgetMs: 5 * 60_000,
      // Once it has answered: about a minute of silence, not 20 s. A restart cancels running syncs.
      unhealthyThreshold: 6,
    });
    // A `daemon.shutdown` control request makes the daemon drain and exit 0 *voluntarily*, which the
    // supervisor cannot distinguish from a crash (`#explicitStop` is only set by OUR stop()/restart()).
    // That auto-respawn is exactly the point — it is what makes "safe restart" restart. But without
    // this, five graceful restarts inside the breaker's 60 s window — i.e. an ordinary
    // rebuild-and-restart dev loop — would trip the crash-loop breaker and silently disable respawn
    // until the whole app restarted. A clean exit 0 is not a crash, so it must not count as a failure.
    // This listener runs during the 'exit' emit, i.e. *before* the breaker records the failure.
    proc.on('exit', ({ code, expected }) => {
      if (!expected && code === 0) proc.resetCrashLoop();
    });
    this.#proc = proc;
    this.#owns = true;

    try {
      await proc.start();
    } catch {
      this.#owns = false;
      this.#proc = undefined;
      return false;
    }

    // `Daemon.start()`'s own composition order brings up the bridge and rclone BEFORE the control
    // server binds, so the socket is not necessarily listening the instant the process spawns.
    // Poll briefly so the caller's very first `bridge.connect()` right after this resolves has a
    // real chance of succeeding instead of racing a socket that isn't there yet — the app's own
    // background polling would eventually catch up regardless, this just avoids a needless first
    // "Unreachable" flash.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (await probeLocal(1_000)) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return true;
  }

  /**
   * Whether this app owns a daemon child that is alive, starting, or waiting out a restart backoff —
   * i.e. whether "nothing answers on the socket" means "it is on its way" rather than "there is none".
   * The updater's quiet-moment check reads it (`updateGate.ts`); a crash-looped or stopped child is
   * deliberately NOT counted, since waiting on one would hold back the very update that may repair it.
   */
  get supervising(): boolean {
    const state = this.#proc?.state;
    return this.#owns && (state === 'running' || state === 'starting' || state === 'backoff');
  }

  /**
   * Whether this app started the daemon behind the local socket. `false` for one it merely ADOPTED
   * (a systemd unit, a manual run) — `start()` leaves those alone, and so must the updater: swapping
   * this app's binary does not touch another install's daemon, and draining one would stop a service
   * nothing here can bring back (the unit restarts on failure only, and a drain exits 0).
   */
  get owns(): boolean {
    return this.#owns && this.#proc !== undefined;
  }

  /**
   * Start watching the owned child for its exit, BEFORE whatever will make it exit is sent; call the
   * returned function to wait for it. Resolves `true` once the process has actually ended, `false` on
   * timeout, and `true` at once when there is no live owned child to wait for.
   *
   * Exists because "the control socket stopped answering" is not "the process is gone": the daemon
   * closes its control server in the MIDDLE of its teardown, then still stops its engines, rclone and
   * the bridge and flushes settings. The updater terminates a still-running child (forcefully, on
   * Windows) when it latches the supervisor, so it has to wait for the real exit first.
   */
  watchExit(): (timeoutMs: number) => Promise<boolean> {
    const proc = this.#proc;
    if (!this.#owns || proc === undefined || proc.pid === null) return () => Promise.resolve(true);
    const exited = new Promise<boolean>((resolve) => proc.once('exit', () => resolve(true)));
    return (timeoutMs) =>
      Promise.race([
        exited,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs).unref()),
      ]);
  }

  /** No-op unless *this instance* actually owns the running child. Safe to call unconditionally on quit. */
  async stop(): Promise<void> {
    if (!this.#owns || !this.#proc) return;
    await this.#proc.stop();
    this.#proc = undefined;
    this.#owns = false;
  }
}
