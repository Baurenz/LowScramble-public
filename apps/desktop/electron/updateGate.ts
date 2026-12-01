/**
 * "Is now a good moment to swap the app's binary?" — the decision, with no Electron in it.
 *
 * Pure on purpose: the questions that decide whether an unattended update may restart the app are
 * the ones worth testing, and `autoUpdate.ts` imports `electron` and `electron-updater`, which a
 * unit test cannot load. The controller gathers the facts (the local daemon's status, window
 * visibility, system idle time) and this function judges them.
 *
 * ## What counts as a bad moment
 *
 *  - **Anything is transferring on this machine.** A folder pair, a direct SFTP pair, a machine
 *    backup or a restore. The drain (`daemon.shutdown`, ADR-0013) would wait for a sync job and stop
 *    a machine backup safely, but "safe" is not "free": a machine backup that is still seeding has no
 *    parent snapshot, so a stop makes the next run re-read everything already stored. Waiting until
 *    nothing runs costs nothing — updates are not urgent, a week of re-reading is not nothing.
 *  - **The owner is looking at the window.** A visible, un-minimised window is closed by the
 *    restart. Not when the machine itself has been idle for a while: then nobody is looking, whatever
 *    the window says.
 *
 * Deliberately NOT a bad moment: an open quota hold, a pair waiting for a decision, a parked pair.
 * None of them is running, so none is interrupted, and a tool that waited for those to clear would
 * never update on exactly the machines that most need a fix.
 *
 * ## Which daemon
 *
 * Always THIS machine's own daemon, never the one the window happens to be driving: the app starts a
 * local daemon in every connection mode, and an update restarts it whether or not the window is
 * pointed at another device. Judging the remote daemon instead would let an update tear down a
 * running local backup because the window was left pointed at another device.
 *
 * ## When the daemon does not answer
 *
 * Three different silences, three different verdicts ({@link DaemonLook}):
 *
 *  - **`silent`** — something is listening and did not answer. A busy or wedged daemon: never idle.
 *    The probe competes with transfers for one core (CODEBASE.md, "a timing-out bridge probe usually
 *    means busy"), so a missing answer is evidence of work, not of its absence. No bound: an
 *    unattended install cannot repair a wedged daemon anyway (an unconfirmed drain is an error), so
 *    waiting costs nothing.
 *  - **`absent`, and this app is supervising a child** — the daemon is starting or sitting out a
 *    restart backoff. Wait, but only {@link ABSENT_POLLS_TO_TRUST} looks: a daemon that has not come
 *    up in that long is not about to run a transfer, and holding back the update that may repair it
 *    would be backwards.
 *  - **`absent`, nothing supervised** — there is no daemon to protect.
 */
import type { DaemonStatus } from '@lowscramble/ipc';

/** A visible window is treated as "not in use" once the whole machine has been idle this long. */
export const WINDOW_IDLE_AFTER_SECONDS = 10 * 60;

/**
 * Looks in a row (a minute apart) at which a supervised-but-absent local daemon is still waited on
 * before it counts as "nothing running". Five minutes is far longer than a start or a restart backoff
 * (30 s at most) takes.
 */
export const ABSENT_POLLS_TO_TRUST = 5;

/** What one look at this machine's own daemon turned up. */
export type DaemonLook =
  | { kind: 'status'; status: DaemonStatus }
  /**
   * Something answers (or listens) on the local socket, but this app did not start it — a systemd
   * unit, a manual run. Swapping this app's binary does not touch it, so there is nothing of its to
   * protect and nothing to wait for.
   */
  | { kind: 'foreign' }
  /** Nothing listens on the local socket. `supervised`: this app owns a child that is up or coming up. */
  | { kind: 'absent'; supervised: boolean }
  /** Something accepted the connection and did not answer in time. */
  | { kind: 'silent' };

export interface GoodMomentFacts {
  daemon: DaemonLook;
  /** Consecutive looks that came back `absent` while supervised, this one included. */
  absentPolls: number;
  /** Any of this app's windows is visible and not minimised. */
  windowVisible: boolean;
  /** Seconds since the last keyboard/mouse input on this machine (`powerMonitor`). */
  systemIdleSeconds: number;
}

export type GoodMomentVerdict = { ok: true } | { ok: false; reason: string };

/** What is running on this daemon right now, as a short noun phrase — or `undefined` when nothing is. */
export function busyWith(status: DaemonStatus): string | undefined {
  for (const vault of status.vaults) {
    if (vault.folders.some((f) => f.progress !== undefined)) return `a sync in vault "${vault.name}"`;
  }
  for (const target of status.directTargets ?? []) {
    if (target.folders.some((f) => f.progress !== undefined)) return 'a direct sync';
  }
  for (const machine of status.machineBackups ?? []) {
    if (machine.progress !== undefined) return 'a machine backup';
    if (machine.restore !== undefined) return 'a restore';
  }
  return undefined;
}

export function judgeGoodMoment(facts: GoodMomentFacts): GoodMomentVerdict {
  if (facts.windowVisible && facts.systemIdleSeconds < WINDOW_IDLE_AFTER_SECONDS) {
    return { ok: false, reason: 'the window is open and the machine is in use' };
  }
  const { daemon } = facts;
  switch (daemon.kind) {
    case 'status': {
      // A daemon that is still coming up has not yet shown what it is about to run: its scheduler
      // launches pairs a moment after boot, and `progress` only appears with the first frame.
      if (daemon.status.health === 'starting') {
        return { ok: false, reason: 'the local daemon is still starting' };
      }
      const busy = busyWith(daemon.status);
      return busy === undefined ? { ok: true } : { ok: false, reason: `${busy} is running` };
    }
    case 'foreign':
      return { ok: true };
    case 'silent':
      return { ok: false, reason: 'the local daemon is not answering — it may be busy' };
    case 'absent':
      if (daemon.supervised && facts.absentPolls < ABSENT_POLLS_TO_TRUST) {
        return { ok: false, reason: 'the local daemon is still starting' };
      }
      return { ok: true };
  }
}
