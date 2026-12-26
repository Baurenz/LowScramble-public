import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LoggerLike } from './logging.js';
import { nullLogger } from './logging.js';

/**
 * Email alerts: "this machine can no longer make restore points".
 *
 * Why this exists: a daemon that is logged out of Scramble, or whose last restore point is days
 * old, looks IDENTICAL to a healthy one until the day the restore point is needed (2026-10-02: the
 * bridge was dead of a lost session for hours and the log said nothing). Nothing in the GUI helps
 * when nobody has the GUI open. So the owner is mailed, with the exact steps to fix it.
 *
 * Shape, deliberately small:
 *  - {@link evaluateConditions} is PURE: a snapshot of the daemon → the set of problems that exist.
 *  - {@link AlertMonitor} owns the time: a problem must persist past a grace period before it is
 *    mailed (a restart or one slow `scramble-cli status` is not an incident), is re-mailed at most
 *    once a day, and sends one "resolved" mail when it clears. State is persisted, so a monitor that
 *    restarts every hour does not re-send every hour — and does not forget it already told you.
 *  - A failed send is never recorded as sent: it is retried on the next tick.
 *
 * Since 2026-11-06 (ADR-0018) this logic runs in the CENTRAL monitor (`hub.ts`), one instance per
 * machine, fed by that machine's heartbeats — a machine never mails about itself, because the
 * failure that matters most (it is off, asleep, off the tailnet) is one it cannot report.
 */

export const ALERT_STATE_FILE = 'alerts-state.json';

/** A restore point older than this on an enabled, already-seeded machine is an alert. */
export const DEFAULT_STALE_HOURS = 36;
/** A machine that has never completed its FIRST restore point after this long is stuck, not seeding. */
export const SEED_STALLED_DAYS = 10;
const RENAG_MS = 24 * 60 * 60_000;
/**
 * A restore point that left files out (restic exit 3) is still a restore point — `ok` stays true and
 * nothing goes stale — but it is not the whole machine. One such run can be a file that changed
 * under the walk (seen live: one `rate-limits/budget-*.json` of the Scramble client itself);
 * the SAME outcome on consecutive runs is a hole nobody sees (seen live: a NAS source left
 * thousands of files out for two weeks while every run read "ok"). So: mail when it repeats, or at
 * once when it is big.
 */
export const PARTIAL_REPEAT_RUNS = 2;
export const PARTIAL_BIG_ERRORS = 100;

export interface AlertConfig {
  to: string[];
  from: string;
  apiKey: string;
  staleMs: number;
}


// ── conditions ──────────────────────────────────────────────────────────────

export interface MachineAlertInput {
  id: string;
  name: string;
  enabled: boolean;
  createdAt: string;
  /** Set once a snapshot exists; a machine without it is still seeding. */
  firstSnapshotAt?: string;
  /** Newest run the daemon remembers (it only keeps one). */
  lastRun?: {
    ok: boolean;
    stopped?: string;
    finishedAt?: string;
    snapshotId?: string;
    message: string;
    /** restic exit 3: the snapshot was committed, but some source files could not be read. */
    incomplete?: boolean;
    /** How many source files could not be read (restic's true count, not the sample). */
    errors?: number;
  };
}

/** What the monitor has learned about restore points that left files out, per machine. */
export interface PartialRunState {
  /** `finishedAt` of the newest partial run counted, so one run is never counted twice. */
  finishedAt: string;
  /** Consecutive committed runs that ended partial. A complete run resets it. */
  streak: number;
  /** Unreadable files in the newest partial run. */
  errors: number;
}

/** "ok", or "ok, partial (N files unreadable)" — never a bare "ok" for a restore point with holes. */
export function runVerdictText(run: NonNullable<MachineAlertInput['lastRun']>): string {
  if (!run.ok) return 'FAILED';
  if (run.incomplete !== true) return 'ok';
  return run.errors !== undefined ? `ok, partial (${String(run.errors)} files unreadable)` : 'ok, partial (some files unreadable)';
}

export interface AlertSnapshot {
  host: string;
  platform: NodeJS.Platform;
  now: number;
  /**
   * `'unknown'` = the CLI could not be asked (timeout/spawn failure). That is neither "logged out"
   * nor "logged in": it must not raise the condition and must not clear one that is already open.
   */
  loggedIn: boolean | 'unknown';
  /** `BridgeCondition` as a string — this module must not depend on core's transport types. */
  bridgeCondition: string;
  machines: MachineAlertInput[];
  /** Newest successful restore point per machine id, as the monitor has observed it. */
  lastSuccessAt: ReadonlyMap<string, number>;
  /** Machine id -> message of a failed run that no later run has succeeded after. */
  openFailures: ReadonlyMap<string, string>;
  /** Machine id -> partial restore points in a row (see {@link PARTIAL_REPEAT_RUNS}). Absent = none. */
  partialRuns?: ReadonlyMap<string, PartialRunState>;
  /**
   * Central monitor only: how long since this machine last reported, and how long silence is
   * tolerated before it is an incident. A laptop is allowed to be off for days; homeserver is not.
   */
  silentForMs?: number;
  silentAfterMs?: number;
  /**
   * Central monitor only: this machine's heartbeat has gone stale, so `machines`/`loggedIn` below say
   * nothing about it. While blind, nothing open is resolved or deleted, and the time a not-yet-mailed
   * condition has been "persisting" is frozen (a laptop that is on two hours a day must still be able
   * to accumulate its grace period across those hours).
   */
  blind?: boolean;
}

/** What the daemon supplies; the monitor adds the time and what it has learned. */
export type BaseSnapshot = Omit<AlertSnapshot, 'now' | 'lastSuccessAt' | 'openFailures' | 'partialRuns'>;

export interface AlertCondition {
  /** Stable identity: the dedupe key. */
  key: string;
  /** How long it must persist before the first mail. */
  graceMs: number;
  subject: string;
  body: string;
  /**
   * `urgent` = a machine that cannot make restore points at all (silent, logged out): these keep their
   * own direct mail even when a notification hub is attached, because they must still arrive when the
   * hub's host is the thing that is down. Default `warn`.
   */
  severity?: 'urgent' | 'warn';
}

const MIN = 60_000;
const SUBJECT_PREFIX = '[LowScramble] ';
const stripPrefix = (subject: string): string => subject.replace(/^\[LowScramble\]\s*/, '');

/** How to sign in again, for the machine that is actually asking. */
export function loginSteps(host: string, platform: NodeJS.Platform): string {
  const gui = `Open the LowScramble window on ${host} (tray icon → Open) and sign in with your Scramble account.`;
  const cli = `Or from a terminal on ${host}: lowscramble login`;
  const remote = `If you are not at the machine: over the tailnet, ssh ${host} first.`;
  return platform === 'linux' ? `${cli}\n${remote}\n(The desktop app, if installed, offers the same sign-in.)` : `${gui}\n${cli}`;
}

function ageText(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  return h >= 48 ? `${String(Math.floor(h / 24))} days` : `${String(h)} hours`;
}

export function evaluateConditions(snap: AlertSnapshot, staleMs: number): AlertCondition[] {
  const out: AlertCondition[] = [];
  const { host } = snap;

  if (snap.silentForMs !== undefined && snap.silentAfterMs !== undefined && snap.silentForMs > snap.silentAfterMs) {
    out.push({
      key: 'offline',
      graceMs: 0, // the silence threshold IS the grace period
      severity: 'urgent',
      subject: `[LowScramble] ${host} has stopped reporting — no restore points while it is silent`,
      body:
        `${host} has sent no heartbeat for ${ageText(snap.silentForMs)} (allowed: ${ageText(snap.silentAfterMs)}). ` +
        `While it is silent, NO restore points are being made on it.\n\n` +
        `Likely causes: the machine is off or asleep, the LowScramble daemon/app is not running ` +
        `(on Windows it starts at login, so nobody is logged in), or Tailscale is down on it.\n\n` +
        `Check: is ${host} powered on and logged in? Then open the LowScramble window, or run: tailscale status`,
    });
  }

  // Two witnesses, either is enough. The CLI's `status` reads the LOCAL session file, so a session
  // the server has revoked (`SessionKeyNotValid`, e.g. a copied session invalidated by another
  // device) still reads `loggedIn: true` there; only the bridge, which talks to the server, sees it
  // and goes `logged-out`. Workstation sat like that for 11 days (2026-12-10..21) with no alert.
  const bridgeLoggedOut = snap.bridgeCondition === 'logged-out';
  if (snap.loggedIn === false || bridgeLoggedOut) {
    out.push({
      key: 'logged-out',
      graceMs: 10 * MIN,
      severity: 'urgent',
      subject: `[LowScramble] ${host} is logged out of Scramble — no restore points`,
      body:
        (snap.loggedIn === false
          ? `${host} has no Scramble session, so it cannot upload and cannot make restore points until it signs in again.\n\n`
          : `Scramble Cloud no longer accepts ${host}'s session (the bridge was signed out by the server; the local ` +
            `session file still exists, so ${host} may look signed in). It cannot upload and cannot make restore ` +
            `points until it signs in again. A common cause is the same session being used on another device.\n\n`) +
        `How to fix it:\n${loginSteps(host, snap.platform)}` +
        (snap.loggedIn === false
          ? `\n\n(If you are sure it is signed in, the Scramble CLI on ${host} is not answering — restart the LowScramble daemon there.)`
          : ''),
    });
  }

  // No witness at all: the CLI cannot be asked (`unknown`, timeout/spawn failure) and the bridge has
  // no verdict on the session either - it is idle (`stopped`) or still `starting`. Without this a
  // machine whose `scramble-cli status` keeps failing sat in a blind spot, neither "logged out" nor
  // "offline", for as long as it lasted. Every other bridge condition already speaks: `healthy` and
  // `saturated` prove the server accepts the session, `logged-out` and a dead bridge have their own
  // alerts, and during `upstream-down` a failing CLI is just Scramble being down. Warn, not urgent: it
  // may well be signed in, and a stale restore point gets its own mail. Not while blind: a stale beat
  // proves nothing.
  if (snap.loggedIn === 'unknown' && snap.blind !== true && ['stopped', 'starting'].includes(snap.bridgeCondition)) {
    out.push({
      key: 'login-unknown',
      graceMs: 2 * 60 * MIN,
      subject: `[LowScramble] ${host}: cannot tell whether it is signed in to Scramble`,
      body:
        `For a while now the Scramble CLI on ${host} has not answered when asked whether it is signed in, ` +
        `and the bridge is "${snap.bridgeCondition}", so nothing shows that uploads work. Restore points may not be made.\n\n` +
        `Try: restart the LowScramble daemon on ${host} (tray → Restart daemon). If it stays like this, ` +
        `sign in again:\n${loginSteps(host, snap.platform)}`,
    });
  }

  // Not `upstream-down` (Scramble's outage — nothing to do), not `saturated` (busy, working),
  // not `logged-out` (its own alert above), not `starting`/`stopped` (transient / deliberate; only with
  // an unanswered CLI do they become "cannot tell", above).
  if (['unreachable', 'crash-loop', 'auth-failed', 'degraded'].includes(snap.bridgeCondition)) {
    out.push({
      key: 'bridge-dead',
      graceMs: 20 * MIN,
      subject: `[LowScramble] ${host}: the Scramble bridge is ${snap.bridgeCondition}`,
      body:
        `The bridge that carries every upload on ${host} has been "${snap.bridgeCondition}" for a while. ` +
        `Nothing can be backed up until it is healthy.\n\nTry: restart the LowScramble daemon on ${host} ` +
        `(tray → Restart daemon). If it keeps coming back, open Activity for the reason.`,
    });
  }

  for (const m of snap.machines) {
    if (!m.enabled) continue;
    const label = `${m.name} (${host})`;

    if (m.firstSnapshotAt === undefined) {
      const age = snap.now - Date.parse(m.createdAt);
      if (Number.isFinite(age) && age > SEED_STALLED_DAYS * 86_400_000) {
        out.push({
          key: `seed-stalled:${m.id}`,
          graceMs: 0,
          subject: `[LowScramble] ${label} has no restore point yet after ${ageText(age)}`,
          body:
            `${label} was added ${ageText(age)} ago and has still not completed its first restore point, ` +
            `so it cannot be restored at all.\n\nThe first backup is paced by the 70 GB/day upload allowance; ` +
            `if this is taking longer than the size of the machine explains, open the machine card for the hold reason.`,
        });
      }
      continue;
    }

    const lastOk = snap.lastSuccessAt.get(m.id) ?? Date.parse(m.firstSnapshotAt);
    const sinceOk = snap.now - lastOk;
    if (Number.isFinite(sinceOk) && sinceOk > staleMs) {
      out.push({
        key: `stale:${m.id}`,
        // Hours, not minutes: a laptop that was off all weekend boots already "stale" and its
        // catch-up backup takes a while. Time spent powered off is not an incident.
        graceMs: 3 * 60 * MIN,
        subject: `[LowScramble] ${label}: newest restore point is ${ageText(sinceOk)} old`,
        body:
          `The last successful restore point of ${label} is ${ageText(sinceOk)} old ` +
          `(alert threshold ${ageText(staleMs)}). If this machine had to be restored today, you would lose that much.\n\n` +
          (m.lastRun !== undefined
            ? `Last run: ${runVerdictText(m.lastRun)} — ${m.lastRun.message.slice(0, 500)}\n\n`
            : '') +
          `Common causes: the machine was off, it is logged out of Scramble (you would get a separate mail), ` +
          `or today's upload allowance is spent.`,
      });
    }

    // Kept open until a run SUCCEEDS - a later run that is merely stopped (quota brake, shutdown)
    // is not a recovery. Suppressed while a bigger cause is already being reported: logged out, or
    // the bridge down / Scramble down, where every run fails for that one reason.
    const failure = snap.openFailures.get(m.id);
    const biggerCause =
      snap.loggedIn === false ||
      ['upstream-down', 'logged-out', 'unreachable', 'crash-loop', 'auth-failed', 'degraded'].includes(snap.bridgeCondition);
    if (failure !== undefined && !biggerCause) {
      out.push({
        key: `backup-failed:${m.id}`,
        graceMs: 30 * MIN,
        subject: `[LowScramble] ${label}: the last backup failed`,
        body: `The last backup run of ${label} failed:\n\n${failure}\n\nIt retries by itself; you get a "resolved" mail when a run succeeds.`,
      });
    }

    // Not suppressed by a bigger cause: the restore point exists and is what a restore would get.
    const partial = snap.partialRuns?.get(m.id);
    if (partial !== undefined && (partial.streak >= PARTIAL_REPEAT_RUNS || partial.errors >= PARTIAL_BIG_ERRORS)) {
      const runs = partial.streak > 1 ? `The last ${String(partial.streak)} restore points` : 'The last restore point';
      out.push({
        key: `partial:${m.id}`,
        graceMs: 0, // the repeat (or the size) IS the grace
        subject: `[LowScramble] ${label}: restore points are missing ${String(partial.errors)} unreadable files`,
        body:
          `${runs} of ${label} could not read every file ` +
          `(restic exit 3; newest: ${String(partial.errors)} files). They ARE restore points, ` +
          `but those files are not in them, so a restore would come back without them.\n\n` +
          (m.lastRun !== undefined ? `Last run: ${runVerdictText(m.lastRun)} — ${m.lastRun.message.slice(0, 500)}\n\n` : '') +
          `The unreadable paths are listed on the machine card. Usual causes: files the backup user may not ` +
          `open, a mount that cannot answer, or a file that changes during every run (exclude it). ` +
          `You get a "resolved" mail when a run reads everything.`,
      });
    }
  }
  return out;
}

// ── the monitor ─────────────────────────────────────────────────────────────

export interface AlertMail {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

export type SendMail = (mail: AlertMail) => Promise<void>;

/**
 * One alert (or its "resolved"), in the shape an attached notification hub wants: `subject` WITHOUT the
 * `[LowScramble] ` mail prefix, a stable `key` per condition (a resolved pairs with its failure), and
 * how loud it is. `mailed` is only set on an urgent failure: whether its direct mail went out.
 */
export interface AlertNotice {
  key: string;
  subject: string;
  body: string;
  severity: 'urgent' | 'warn' | 'info';
  state: 'fail' | 'ok';
  mailed?: boolean;
}

/** Hands a notice to the attached hub. `true` = accepted (it is now the hub's to deliver). Never throws. */
export type NotifyHandoff = (notice: AlertNotice) => Promise<boolean>;

/** Resend over HTTPS. Throws on any non-2xx so the monitor does not record a failed send as sent. */
export function resendSender(apiKey: string, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): SendMail {
  return async (mail) => {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: mail.from, to: mail.to, subject: mail.subject, text: mail.text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      // The response body can echo request details; keep only the status.
      throw new Error(`Resend answered HTTP ${String(res.status)}`);
    }
  };
}

interface ConditionState {
  firstSeen: number;
  /** What the resolved mail calls it (the key alone carries an opaque machine id). */
  title?: string;
  /** Last time the owner was told about it (by mail, or by the hub taking it over), if ever. */
  lastSent?: number;
  /**
   * The notification hub holds an OPEN failure for this condition (it accepted our hand-over). Whatever
   * the hub opened, the hub is told when it clears — and retried until it accepts, never silently
   * dropped — so its list of open problems cannot go stale. Persisted: a restart must not forget it.
   */
  hub?: boolean;
}

interface PersistedState {
  version: 1;
  welcomed?: boolean;
  /** Newest successful restore point per machine id (epoch ms). */
  lastSuccessAt: Record<string, number>;
  openFailures: Record<string, string>;
  /** Optional so a state file written before 2026-12-01 still loads. */
  partialRuns?: Record<string, PartialRunState>;
  active: Record<string, ConditionState>;
  /** When the monitor last completed a tick - a long gap means the daemon (or machine) was down. */
  savedAt?: number;
}

export interface AlertMonitorOptions {
  config: AlertConfig;
  statePath: string;
  send: SendMail;
  snapshot: () => Promise<BaseSnapshot>;
  logger?: LoggerLike;
  now?: () => number;
  /** Send the one-time "alerts are on" mail. Default true; the central monitor does it once itself. */
  welcome?: boolean;
  /**
   * Asked before every mail. `false` = hold everything unsent (nothing is recorded as sent, so it
   * goes out the moment this turns true). The standby monitor uses it to stay quiet while the
   * primary is alive.
   */
  canSend?: () => boolean;
  /**
   * Optional notification hub. Without it every alert is a direct mail, exactly as before. With it,
   * `warn` alerts and every "resolved" are handed over INSTEAD of mailed (the hub digests them), an
   * `urgent` alert is still mailed at once and ALSO handed over (so the hub's Telegram and daily
   * summary know about it), and a hand-over that is refused falls back to the direct mail.
   */
  notify?: NotifyHandoff;
}

export class AlertMonitor {
  readonly #o: AlertMonitorOptions;
  readonly #log: LoggerLike;
  readonly #now: () => number;
  #state: PersistedState = { version: 1, lastSuccessAt: {}, openFailures: {}, active: {} };
  #stopped = false;
  #inFlight: Promise<void> | undefined;
  #loaded = false;
  #running = false;
  #resetPending = false;
  constructor(options: AlertMonitorOptions) {
    this.#o = options;
    this.#log = options.logger ?? nullLogger;
    this.#now = options.now ?? ((): number => Date.now());
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.#o.statePath, 'utf8')) as Partial<PersistedState>;
      if (parsed.version === 1) {
        this.#state = {
          version: 1,
          ...(parsed.welcomed === true ? { welcomed: true } : {}),
          lastSuccessAt: parsed.lastSuccessAt ?? {},
          openFailures: parsed.openFailures ?? {},
          ...(parsed.partialRuns !== undefined ? { partialRuns: parsed.partialRuns } : {}),
          active: parsed.active ?? {},
          ...(parsed.savedAt !== undefined ? { savedAt: parsed.savedAt } : {}),
        };
      }
    } catch {
      /* first run, or unreadable: start empty — worst case one repeated mail, never a missed one */
    }
  }

  async #save(): Promise<void> {
    const tmp = `${this.#o.statePath}.tmp-${String(process.pid)}`;
    try {
      await mkdir(dirname(this.#o.statePath), { recursive: true });
      await writeFile(tmp, JSON.stringify(this.#state), 'utf8');
      await rename(tmp, this.#o.statePath);
    } catch (err) {
      this.#log.warn('could not persist the alert state', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async #mail(subject: string, text: string): Promise<boolean> {
    if (this.#o.canSend !== undefined && !this.#o.canSend()) return false;
    try {
      await this.#o.send({ from: this.#o.config.from, to: this.#o.config.to, subject, text });
      return true;
    } catch (err) {
      this.#log.warn('could not send an alert mail — will retry', {
        subject,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** Hand a notice to the attached hub. `false` = no hub, not allowed to speak, or the hub said no (or threw). */
  async #handoff(notice: AlertNotice): Promise<boolean> {
    const notify = this.#o.notify;
    if (notify === undefined) return false;
    if (this.#o.canSend !== undefined && !this.#o.canSend()) return false;
    try {
      return await notify(notice);
    } catch (err) {
      this.#log.warn('could not hand an alert to the notification hub', {
        subject: notice.subject,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  #mailNotice(notice: AlertNotice): Promise<boolean> {
    return this.#mail(`${SUBJECT_PREFIX}${notice.subject}`, notice.body);
  }

  /**
   * Tell the owner a condition is (still) open. Returns whether they now know — the caller records
   * that, and a failure is retried on the next tick. The direct mail is the floor under everything:
   * no hub, a refused hand-over, and every `urgent` failure go through it. A hand-over the hub
   * accepted marks the condition `hub` (see {@link ConditionState.hub}); an urgent one is mailed here
   * and mirrored to the hub by the caller.
   */
  async #announceFailure(notice: AlertNotice, s: ConditionState): Promise<boolean> {
    if (this.#o.canSend !== undefined && !this.#o.canSend()) return false;
    if (this.#o.notify === undefined || notice.severity === 'urgent') return this.#mailNotice(notice);
    if (await this.#handoff(notice)) {
      s.hub = true;
      return true;
    }
    return this.#mailNotice(notice);
  }

  /**
   * Forget every open condition (not what was learned about restore points). The standby calls this
   * when the primary comes back: whatever it had mailed during the takeover is the primary's to
   * judge now, and a stale entry would later produce a late, spurious "resolved".
   */
  reset(): void {
    this.#resetPending = true;
  }

  /** Stop for good: no new tick starts, and the one in flight finishes before this resolves. */
  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#inFlight;
  }

  /** One evaluation. Never throws; overlapping calls are dropped. */
  async tick(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    this.#inFlight = this.#tick().finally(() => {
      this.#running = false;
    });
    await this.#inFlight;
  }

  async #tick(): Promise<void> {
    try {
      await this.#load();
      if (this.#resetPending) {
        this.#resetPending = false;
        this.#state.active = {};
      }
      const now = this.#now();
      const base = await this.#o.snapshot();
      if (this.#stopped) return;

      // A long gap since the last tick = the daemon/machine was down. A problem first seen before
      // that gap has not been "persisting" through it: restart its grace instead of mailing at once.
      const gap = this.#state.savedAt === undefined ? 0 : now - this.#state.savedAt;
      if (base.blind === true) {
        for (const st of Object.values(this.#state.active)) if (st.lastSent === undefined) st.firstSeen += gap;
      } else if (gap > 30 * MIN) {
        for (const st of Object.values(this.#state.active)) if (st.lastSent === undefined) st.firstSeen = now;
      }

      // Learn, from what the daemon reports now, the newest successful restore point and whether a
      // failure is still open. A machine with no remembered success gets the benefit of the doubt
      // (now) unless its newest run tells us better - otherwise enabling alerts on a machine whose
      // last run failed would claim it is as stale as its very first snapshot.
      for (const m of base.machines) {
        const run = m.lastRun;
        const known = this.#state.lastSuccessAt[m.id];
        if (run?.ok === true && run.snapshotId !== undefined && run.finishedAt !== undefined) {
          // The sender's clock: a machine whose clock ran ahead must not park a success in the future.
          const at = Math.min(Date.parse(run.finishedAt), now);
          if (Number.isFinite(at) && at > (known ?? 0)) this.#state.lastSuccessAt[m.id] = at;
          delete this.#state.openFailures[m.id];
        } else if (known === undefined && m.firstSnapshotAt !== undefined) {
          this.#state.lastSuccessAt[m.id] = run === undefined ? Date.parse(m.firstSnapshotAt) : now;
        }
        if (run !== undefined && !run.ok && run.stopped === undefined) {
          this.#state.openFailures[m.id] = run.message.slice(0, 500);
        }
        // Only a COMMITTED run says anything about holes: a failed or stopped run committed nothing,
        // and an "unchanged" run (ok, no snapshot) left the newest restore point as it was.
        // Only the newest run is ever seen: a complete run that came and went while no beat arrived
        // is missed, so the streak can over-count after a long gap. That errs towards one mail too
        // many, never one too few. A disabled machine starts from zero when it comes back.
        if (!m.enabled) delete this.#state.partialRuns?.[m.id];
        else if (run?.ok === true && run.snapshotId !== undefined && run.finishedAt !== undefined) {
          const partials = (this.#state.partialRuns ??= {});
          const seen = partials[m.id];
          if (run.incomplete === true) {
            if (seen?.finishedAt !== run.finishedAt) {
              partials[m.id] = { finishedAt: run.finishedAt, streak: (seen?.streak ?? 0) + 1, errors: run.errors ?? 0 };
            }
          } else {
            delete partials[m.id];
          }
        }
      }

      // What is learned is keyed by ids the SENDER chose: forget the ones it no longer reports, or a
      // misbehaving machine could grow this file without bound. Not while blind — an empty list then
      // means "unknown", not "none".
      if (base.blind !== true) {
        const ids = new Set(base.machines.map((m) => m.id));
        for (const id of Object.keys(this.#state.lastSuccessAt)) if (!ids.has(id)) delete this.#state.lastSuccessAt[id];
        for (const id of Object.keys(this.#state.openFailures)) if (!ids.has(id)) delete this.#state.openFailures[id];
        for (const id of Object.keys(this.#state.partialRuns ?? {})) if (!ids.has(id)) delete this.#state.partialRuns![id];
      }

      const conditions = evaluateConditions(
        {
          ...base,
          now,
          lastSuccessAt: new Map(Object.entries(this.#state.lastSuccessAt)),
          openFailures: new Map(Object.entries(this.#state.openFailures)),
          partialRuns: new Map(Object.entries(this.#state.partialRuns ?? {})),
        },
        this.#o.config.staleMs,
      );
      const present = new Set(conditions.map((c) => c.key));
      // Could not ask the CLI, or the bridge has no verdict yet (a daemon restart passes through
      // `starting`; the monitor without a heartbeat says `unknown`): an open logged-out condition stays
      // open, neither raised nor cleared. Otherwise every daemon restart while signed out would send a
      // "resolved" and then a new "logged out" ten minutes later. NOT `stopped`: that is the bridge's
      // deliberate idle state, and holding on it could keep the alert open forever after a re-login.
      const bridgeUndecided = ['unknown', 'starting'].includes(base.bridgeCondition);
      if ((base.loggedIn === 'unknown' || bridgeUndecided) && base.loggedIn !== false && this.#state.active['logged-out'] !== undefined) {
        present.add('logged-out');
      }
      // An open "cannot tell" closes only on evidence: the CLI answers again, or the bridge proves the
      // session (`healthy`/`saturated`) or disproves it (`logged-out`, which has its own alert). A bridge
      // passing through a state that says nothing about the session (dead, Scramble down) is not that.
      if (
        base.loggedIn === 'unknown' &&
        base.blind !== true &&
        !['healthy', 'saturated', 'logged-out'].includes(base.bridgeCondition) &&
        this.#state.active['login-unknown'] !== undefined
      ) {
        present.add('login-unknown');
      }
      // Same for a bridge we cannot see (the central monitor has lost the machine's heartbeat).
      if (base.bridgeCondition === 'unknown' && this.#state.active['bridge-dead'] !== undefined) present.add('bridge-dead');
      // Blind: everything open stays open (only `offline` is judged on its own evidence).
      if (base.blind === true) for (const key of Object.keys(this.#state.active)) if (key !== 'offline') present.add(key);
      const liveMachines = new Set(base.machines.filter((m) => m.enabled).map((m) => m.id));

      if (this.#o.welcome !== false && this.#state.welcomed !== true) {
        const ok = await this.#mail(
          `[LowScramble] alerts are on for ${base.host}`,
          `This machine will mail you here when it is logged out of Scramble, when its restore points get old, ` +
            `or when a backup keeps failing — with the steps to fix it.\n\nThis is the only mail you get when all is well.`,
        );
        if (ok) this.#state.welcomed = true;
      }

      for (const c of conditions) {
        const s = (this.#state.active[c.key] ??= { firstSeen: now });
        s.title = stripPrefix(c.subject);
        if (now - s.firstSeen < c.graceMs) continue;
        const severity = c.severity ?? 'warn';
        const notice: AlertNotice = { key: c.key, subject: s.title, body: c.body, severity, state: 'fail' };
        if (s.lastSent === undefined || now - s.lastSent >= RENAG_MS) {
          if (await this.#announceFailure(notice, s)) s.lastSent = now;
        }
        // An urgent alert is mailed on its own, and ALSO shown to the hub (its Telegram, its daily
        // summary) - tried on every tick until the hub takes it, so a hub that is briefly away or over
        // budget gets it late rather than never, and a failing mail is not what decides it.
        if (severity === 'urgent' && s.hub !== true && (await this.#handoff({ ...notice, mailed: s.lastSent !== undefined }))) {
          s.hub = true;
        }
      }

      for (const [key, s] of Object.entries(this.#state.active)) {
        if (present.has(key)) continue;
        // A machine that was disabled or removed is not "resolved", it is gone: say nothing.
        const machineId = key.includes(':') ? key.slice(key.indexOf(':') + 1) : undefined;
        const cleared = (subject: string, body: string): AlertNotice => ({ key, subject, body, severity: 'info', state: 'ok' });
        if (machineId !== undefined && base.blind !== true && !liveMachines.has(machineId)) {
          // Gone, not resolved: no mail. But a hub that holds it open is told, once, so it does not list it for a week.
          if (s.hub === true) await this.#handoff(cleared(`${base.host}: no longer monitored — ${s.title ?? key}`, `${base.host} is no longer reported on.`));
          delete this.#state.active[key];
          continue;
        }
        const resolved = cleared(`${base.host}: resolved — ${s.title ?? key}`, `This has cleared on ${base.host}: ${s.title ?? key}`);
        // Only say "resolved" about something we actually told them about - and if that fails, keep
        // the entry so the next tick tries again (the owner would otherwise think it is open).
        if (s.lastSent === undefined) {
          // Never told by mail (e.g. the mail kept failing) - but a hub that was shown it must hear it cleared.
          if (s.hub === true) await this.#handoff(resolved);
          delete this.#state.active[key];
        } else {
          // The hub closes what the hub opened (retried until it accepts); everything else is closed by
          // mail when the hub will not take it.
          const hubOwns = s.hub === true && this.#o.notify !== undefined;
          let told = await this.#handoff(resolved);
          if (!told && !hubOwns) told = await this.#mailNotice(resolved);
          if (told) delete this.#state.active[key];
        }
      }
      this.#state.savedAt = now;
      await this.#save();
    } catch (err) {
      this.#log.warn('alert evaluation failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
