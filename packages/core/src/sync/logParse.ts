/**
 * Parsing rclone's `--use-json-log` stream into structured events.
 *
 * ## What rclone actually emits (captured from the real v1.74.4, 2026-07-22)
 *
 * NDJSON on **stderr**, one object per line:
 *
 * ```json
 * {"time":"…","level":"info","msg":"Copied (new)","size":19,"object":"f0.txt",
 *  "objectType":"*local.Object","source":"operations/copy.go:380"}
 * {"time":"…","level":"notice","msg":"  18 B / 18 B, 100%, 0 B/s, ETA -\n","stats":{…}}
 * ```
 *
 * Three things about that stream drive the design here:
 *
 * 1. **ANSI colour codes live *inside* `msg`**, even under `--use-json-log`
 *    (`"- <ESC>[34mWARNING<ESC>[0m  <ESC>[35mNew or changed in both paths<ESC>[0m…"`). Every
 *    pattern below therefore matches against a stripped copy.
 * 2. **The same event can arrive in two different shapes.** A safety abort is
 *    `{"level":"error","msg":"too many deletes (>50%, 6 of 11) on Path1 \"…\"","object":"Safety
 *    abort"}` — the words "Safety abort" are in `object`, not `msg` — whereas the plain-text logger
 *    renders it as `Safety abort: too many deletes …`. Both forms are recognised.
 * 3. **Not every line is JSON.** A bad flag makes rclone print a cobra usage block in plain text
 *    before the JSON logger is even installed (observed: `Error: unknown flag: --conflict-resolve`
 *    followed by ~110 lines of help). A parse failure must therefore never throw and never be
 *    mistaken for "nothing happened" — unparseable lines are surfaced as `raw` records.
 *
 * ## Exit codes (observed)
 *
 * | code | meaning here |
 * |---|---|
 * | 0 | success (a conflict is still a *successful* bisync — both copies were preserved) |
 * | 1 | safety abort (`too many deletes`, `all files were changed`) |
 * | 3 | source/destination directory not found |
 * | 7 | bisync critical error — needs `--resync` |
 * | 143 | killed by SIGTERM, i.e. our own `cancel()` |
 *
 * ## Quota errors — caveat
 *
 * The Scramble bridge's 70 GB/day upload quota and per-file size limit surface as a 403 carrying
 * `DailyUploadQuotaExceeded`/`FileSizeLimitExceeded` (CODEBASE.md gotcha — both are non-retryable
 * terminals). The exact rclone wrapper line for these has **never been captured live** — no real
 * quota hit has been observed and logged yet, unlike everything else in this file, which is
 * transcribed from real rclone output. The pattern below matches on the vendor's own error
 * identifiers appearing anywhere in a line rather than a specific wrapper shape, which should survive
 * whatever rclone's actual wording turns out to be — but treat it as inference until the next real
 * 403 confirms it, per this project's live-verification rule.
 */

import type { RcCoreStats } from '../rclone/types.js';

/** Longest single log line we keep; rclone can emit multi-KiB messages (the resync "Tip:" block). */
const MAX_MESSAGE_CHARS = 4_000;

/** SGR sequences: ESC `[` … `m`. Written as `\u001b` so no literal control byte lives in source. */
const ANSI_RE = /\u001b\[[0-9;]*m/g;

/** Remove SGR colour codes. rclone embeds them in `msg` even under `--use-json-log`. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export interface RcloneLogRecord {
  /** `true` when the line was not valid JSON — `msg` then holds the raw text. */
  raw: boolean;
  level: string;
  /** ANSI-stripped, truncated to a sane length. */
  msg: string;
  time?: string;
  /** rclone's `object` field: usually a path, sometimes a pseudo-object like `"Safety abort"`. */
  object?: string;
  objectType?: string;
  size?: number;
  source?: string;
  stats?: RcCoreStats;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Parse one line. **Never throws.**
 *
 * Returns `null` only for a blank line; anything else comes back as a record, with `raw: true`
 * when it was not JSON. Callers must keep those: they are where "unknown flag" ends up.
 */
export function parseLogLine(line: string): RcloneLogRecord | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  if (!trimmed.startsWith('{')) {
    return { raw: true, level: 'raw', msg: truncate(stripAnsi(trimmed)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { raw: true, level: 'raw', msg: truncate(stripAnsi(trimmed)) };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { raw: true, level: 'raw', msg: truncate(stripAnsi(trimmed)) };
  }

  const obj = parsed as Record<string, unknown>;
  const record: RcloneLogRecord = {
    raw: false,
    level: asString(obj['level']) ?? 'info',
    msg: truncate(stripAnsi(typeof obj['msg'] === 'string' ? obj['msg'] : '')),
  };
  const time = asString(obj['time']);
  if (time !== undefined) record.time = time;
  const object = asString(obj['object']);
  if (object !== undefined) record.object = stripAnsi(object);
  const objectType = asString(obj['objectType']);
  if (objectType !== undefined) record.objectType = objectType;
  if (typeof obj['size'] === 'number') record.size = obj['size'];
  const source = asString(obj['source']);
  if (source !== undefined) record.source = source;
  const stats = obj['stats'];
  if (typeof stats === 'object' && stats !== null && !Array.isArray(stats)) {
    record.stats = stats as RcCoreStats;
  }
  return record;
}

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

/** A semantically-classified line. Everything the engine reacts to has a variant here. */
export type BisyncSignal =
  /** `- WARNING  New or changed in both paths - <relative path>` */
  | { kind: 'conflict'; path: string }
  /** `- Path1  Renaming Path1 copy - <absolute path>.conflict1` */
  | { kind: 'conflict-rename'; side: 1 | 2; absolutePath: string }
  /** bisync's own guard fired. **Never auto-`--force` through this** (ADR-0005). */
  | { kind: 'safety-abort'; reason: string }
  /** A critical error; usually accompanied by a `needs-resync` line. */
  | { kind: 'critical'; reason: string }
  /** The pair has no usable baseline. Requires an explicit user resync. */
  | { kind: 'needs-resync' }
  /**
   * `--resilient` downgraded an abort to "just run it again". Distinct from `needs-resync` on
   * purpose: telling a user to resync when rclone says they do not need to would push them towards
   * the one operation that can overwrite the cloud copy.
   */
  | { kind: 'retryable-abort' }
  /** `--check-access` found the marker on only one side. */
  | { kind: 'access-check-failed'; detail: string }
  | { kind: 'success' }
  /** `Failed to bisync: <reason>` / `Failed to sync: <reason>` — rclone's own summary. */
  | { kind: 'failed'; reason: string }
  /**
   * The Scramble bridge answered a 403 `DailyUploadQuotaExceeded` — the account's rolling-day
   * upload allowance is spent. Non-retryable *now*, but it fixes itself when the window rolls;
   * the scheduler treats it as a clock, not a fault.
   * **Caveat:** the exact line rclone wraps this in has never been captured live — see the module
   * docs — so this matches on the vendor's own error identifier appearing anywhere in the line,
   * which is robust to whatever wrapper text rclone puts around it.
   */
  | { kind: 'quota-exceeded'; reason: string }
  /**
   * A 403 `FileSizeLimitExceeded` — one file is bigger than Scramble will ever accept.
   *
   * Deliberately NOT folded into `quota-exceeded`, even though both arrive as a 403 from the same
   * bridge: waiting does not make the file smaller. Given the quota path's "pause until the window
   * reopens, don't spend the give-up budget" treatment, an oversized file would retry once a day
   * forever without ever parking the pair or telling anyone a human has to act.
   */
  | { kind: 'file-too-large'; reason: string }
  /**
   * The run stopped because it reached the byte budget *we* gave it (`--max-transfer`), not because
   * anything went wrong. Backup-mode staging only — see `args.ts`'s `BISYNC_FORBIDDEN_FLAGS`.
   *
   * Recognising this is not optional: rclone reports the stop as `Failed to copy with 2 errors:
   * last error was: max transfer limit reached as set by --max-transfer` and exits **8** (measured
   * 2026-07-27), so a run that did exactly what it was told looks like a failed one. Left
   * unclassified it would land on the retryable `rclone-error` path and the scheduler would back
   * off and eventually park a pair that is simply pacing itself.
   */
  | { kind: 'transfer-budget-reached' }
  /** A file finished transferring. */
  | { kind: 'transferred'; path: string; bytes?: number }
  /** A stats sample. */
  | { kind: 'stats'; stats: RcCoreStats };

const CONFLICT_RE = /^-\s+WARNING\s+New or changed in both paths\s+-\s+(.+?)\s*$/;
const RENAME_RE = /^-\s+Path([12])\s+Renaming Path[12] copy\s+-\s+(.+?)\s*$/;
const SAFETY_PREFIX_RE = /^Safety abort:\s*(.+)$/;
const CRITICAL_RE = /^Bisync critical error:\s*([\s\S]+)$/;
const NEEDS_RESYNC_RE = /^Bisync aborted\. Must run --resync to recover\./;
const RETRYABLE_ABORT_RE = /^Bisync aborted\. Error is retryable without --resync/;
const ACCESS_FAIL_RE = /^Access test failed:\s*(.+)$/;
const SUCCESS_RE = /^Bisync successful$/;
// rclone summarises with either `Failed to bisync: X` or `Failed to bisync with 2 errors: last
// error was: X` — both observed, so both are matched.
//
// `[\s\S]+`, not `.+`: rclone appends a multi-line "Tip: …" to some failures — the stale-lock one
// is `Failed to bisync: prior lock file found: <path>\nTip: this indicates that another bisync run
// …` (measured live, v1.74.4, 2026-11-10). A single-line `.+$` never matched it, so the failure
// surfaced as the contentless "rclone exited with code 1" for the four days a dead run's lock
// blocked every run of the PRIMARY_SHARE ⇄ NAS pair. Only the first line is the reason.
const FAILED_RE = /^Failed to (?:bi)?sync(?: with \d+ errors?)?:\s*(?:last error was:\s*)?([\s\S]+)$/;
/** rclone's own wording for a leftover bisync lock (a run that died without releasing it). */
const STALE_LOCK_RE = /prior lock file found/i;
const TRANSFERRED_RE = /^(?:Copied|Updated|Renamed|Moved|Deleted|Multi-thread Copied)\b/;
/** See the module docs' "Quota errors — caveat" section. */
const QUOTA_RE = /DailyUploadQuotaExceeded|FileSizeLimitExceeded/;
/** Verbatim from rclone v1.74.4 (measured locally 2026-07-27); appears in both the NOTICE and the
 * `Failed to copy with N errors: last error was: …` summary, so matching anywhere is correct. */
const TRANSFER_BUDGET_RE = /max transfer limit reached as set by --max-transfer/;

/**
 * Classify one record. Returns `null` for the (many) lines that carry no engine-relevant signal.
 *
 * Order matters: `stats` is checked first because a stats record's `msg` is a human progress line
 * that could otherwise be mistaken for something else.
 */
export function classifyLogRecord(record: RcloneLogRecord): BisyncSignal | null {
  if (record.stats !== undefined) return { kind: 'stats', stats: record.stats };

  const msg = record.msg;

  const conflict = CONFLICT_RE.exec(msg);
  if (conflict?.[1] !== undefined) return { kind: 'conflict', path: conflict[1] };

  const rename = RENAME_RE.exec(msg);
  if (rename?.[1] !== undefined && rename[2] !== undefined) {
    return {
      kind: 'conflict-rename',
      side: rename[1] === '1' ? 1 : 2,
      absolutePath: rename[2],
    };
  }

  // Two shapes, same event — see the module docs.
  if (record.object === 'Safety abort') return { kind: 'safety-abort', reason: msg };
  const safety = SAFETY_PREFIX_RE.exec(msg);
  if (safety?.[1] !== undefined) return { kind: 'safety-abort', reason: safety[1] };

  const access = ACCESS_FAIL_RE.exec(msg);
  if (access?.[1] !== undefined) return { kind: 'access-check-failed', detail: access[1] };

  if (NEEDS_RESYNC_RE.test(msg)) return { kind: 'needs-resync' };
  if (RETRYABLE_ABORT_RE.test(msg)) return { kind: 'retryable-abort' };

  const critical = CRITICAL_RE.exec(msg);
  if (critical?.[1] !== undefined) {
    return { kind: 'critical', reason: firstLine(critical[1]) };
  }

  if (SUCCESS_RE.test(msg)) return { kind: 'success' };

  // Ahead of BOTH the quota check and the generic `failed` fallback: this is our own budget being
  // honoured, and rclone dresses it up as an error. It must not be read as the account's quota
  // running out — those are opposite situations (one is us pacing, the other is the wall).
  if (TRANSFER_BUDGET_RE.test(msg)) return { kind: 'transfer-budget-reached' };

  // Checked before the generic `failed` fallback so a quota 403 never gets the retryable
  // `rclone-error` treatment, whatever rclone's exact wrapper text turns out to be.
  const quotaMatch = QUOTA_RE.exec(msg) ?? (record.object !== undefined ? QUOTA_RE.exec(record.object) : null);
  if (quotaMatch !== null) {
    if (quotaMatch[0] === 'FileSizeLimitExceeded') {
      const named = record.object !== undefined ? ` (${record.object})` : '';
      return { kind: 'file-too-large', reason: `A file exceeds Scramble's per-file size limit${named}` };
    }
    return { kind: 'quota-exceeded', reason: "Today's 70 GB upload quota is used up" };
  }

  const failed = FAILED_RE.exec(msg);
  if (failed?.[1] !== undefined) {
    const reason = firstLine(failed[1]);
    // The lock path is noise to a person; what they need is that the folder is locked by another
    // run, and that it is retried. A dead run's lock clears itself (`--max-lock`, and the engine
    // drops it before the next run) — a live one (a manual rclone) ends when that run ends — so
    // the wording must hold for both.
    if (STALE_LOCK_RE.test(reason)) {
      return {
        kind: 'failed',
        reason: 'Another sync of this folder is running or was interrupted and left a lock — a dead run’s lock clears itself, the next run retries.',
      };
    }
    return { kind: 'failed', reason };
  }

  if (record.object !== undefined && TRANSFERRED_RE.test(msg)) {
    return record.size !== undefined
      ? { kind: 'transferred', path: record.object, bytes: record.size }
      : { kind: 'transferred', path: record.object };
  }
  return null;
}

/** Everything an accumulator learned from one rclone run. */
export interface RunObservations {
  /** Latest stats sample, or `undefined` if rclone never emitted one. */
  stats?: RcCoreStats;
  /** Paths reported as changed on both sides, in order, de-duplicated. */
  conflictPaths: string[];
  /** True when the run hit bisync's delete/all-changed guard. */
  safetyAbort: boolean;
  /** True when the pair has no usable baseline and needs an explicit user resync. */
  needsResync: boolean;
  /** True when `--resilient` marked the abort as retryable — the pair does NOT need a resync. */
  retryableAbort: boolean;
  /** True when `--check-access` failed. */
  accessCheckFailed: boolean;
  /** True when the Scramble bridge reported the account's daily upload quota as spent. */
  quotaExceeded: boolean;
  /**
   * True when a file was refused for exceeding Scramble's per-file size limit. Kept apart from
   * {@link quotaExceeded} because only one of the two heals on its own.
   */
  fileTooLarge: boolean;
  /**
   * True when the run stopped at the `--max-transfer` budget we set. **Not a failure** — the pair
   * uploaded what today's quota allowed and the rest is still pending.
   */
  transferBudgetReached: boolean;
  /** True when rclone printed `Bisync successful`. */
  bisyncSuccessful: boolean;
  /** Most specific failure reason seen, preferring rclone's own summary line. */
  failureReason?: string;
  /** Name of the file currently being transferred, from the newest stats sample. */
  currentFile?: string;
  /** Bounded tail of the log for the diagnostics pane. */
  logTail: string[];
}

/**
 * Folds an rclone log stream into {@link RunObservations}.
 *
 * Stateful and incremental so the engine can emit progress while the job runs, and defensive at
 * every step: a malformed line advances nothing rather than throwing, because a parser crash here
 * would abandon a *running* rclone with no supervision.
 */
export class RunLogAccumulator {
  readonly #tailLimit: number;
  #stats: RcCoreStats | undefined;
  #conflicts: string[] = [];
  #conflictSeen = new Set<string>();
  #safetyAbort = false;
  #needsResync = false;
  #retryableAbort = false;
  #accessCheckFailed = false;
  #quotaExceeded = false;
  #fileTooLarge = false;
  #budgetReached = false;
  #quotaReason: string | undefined;
  #success = false;
  #failureReason: string | undefined;
  #criticalReason: string | undefined;
  #safetyReason: string | undefined;
  #tail: string[] = [];

  constructor(options: { logTailLines?: number } = {}) {
    this.#tailLimit = options.logTailLines ?? 40;
  }

  /**
   * Feed one raw line. Returns the signal it produced, or `null`.
   *
   * @throws never — a defect in classification is swallowed and reported as an unparseable line.
   */
  push(line: string): BisyncSignal | null {
    let record: RcloneLogRecord | null;
    try {
      record = parseLogLine(line);
    } catch {
      return null;
    }
    if (record === null) return null;

    // A per-object error line's `msg` is often generic ("object not found") with the actual path
    // only in the separate `object` field — the tail used to drop that field entirely, so a real
    // failure read back as an unattributable one-word reason with no way to say WHICH file. Found
    // live 2026-09-09 chasing a recurring "object not found" with no way to tell which of 4,600+
    // files it was. `'Safety abort'` is excluded: that's a classified signal already carrying its
    // own message, not a real path worth repeating here.
    const tailLine =
      record.stats !== undefined
        ? `[stats] ${record.msg.trim()}`
        : record.level === 'error' && record.object !== undefined && record.object !== 'Safety abort'
          ? `${record.object}: ${record.msg.trim()}`
          : record.msg;
    this.#tail.push(tailLine);
    if (this.#tail.length > this.#tailLimit) this.#tail.shift();

    let signal: BisyncSignal | null;
    try {
      signal = classifyLogRecord(record);
    } catch {
      return null;
    }
    if (signal === null) return null;

    switch (signal.kind) {
      case 'stats':
        this.#stats = signal.stats;
        break;
      case 'conflict':
        if (!this.#conflictSeen.has(signal.path)) {
          this.#conflictSeen.add(signal.path);
          this.#conflicts.push(signal.path);
        }
        break;
      case 'safety-abort':
        this.#safetyAbort = true;
        this.#safetyReason ??= signal.reason;
        break;
      case 'needs-resync':
        this.#needsResync = true;
        break;
      case 'retryable-abort':
        this.#retryableAbort = true;
        break;
      case 'access-check-failed':
        this.#accessCheckFailed = true;
        this.#criticalReason ??= `access check failed: ${signal.detail}`;
        break;
      case 'quota-exceeded':
        this.#quotaExceeded = true;
        this.#quotaReason ??= signal.reason;
        break;
      case 'file-too-large':
        this.#fileTooLarge = true;
        this.#quotaReason ??= signal.reason;
        break;
      case 'transfer-budget-reached':
        this.#budgetReached = true;
        break;
      case 'critical':
        this.#criticalReason ??= signal.reason;
        break;
      case 'success':
        this.#success = true;
        break;
      case 'failed':
        this.#failureReason = signal.reason;
        break;
      default:
        break;
    }
    return signal;
  }

  /** Latest stats sample, if any. */
  get stats(): RcCoreStats | undefined {
    return this.#stats;
  }

  observations(): RunObservations {
    const reason = this.#quotaReason ?? this.#safetyReason ?? this.#criticalReason ?? this.#failureReason;
    const current = this.#stats?.transferring?.[0]?.name;
    return {
      ...(this.#stats !== undefined ? { stats: this.#stats } : {}),
      conflictPaths: [...this.#conflicts],
      safetyAbort: this.#safetyAbort,
      needsResync: this.#needsResync,
      retryableAbort: this.#retryableAbort,
      accessCheckFailed: this.#accessCheckFailed,
      quotaExceeded: this.#quotaExceeded,
      fileTooLarge: this.#fileTooLarge,
      transferBudgetReached: this.#budgetReached,
      bisyncSuccessful: this.#success,
      ...(reason !== undefined ? { failureReason: reason } : {}),
      ...(current !== undefined ? { currentFile: current } : {}),
      logTail: [...this.#tail],
    };
  }
}

function firstLine(text: string): string {
  return (text.split('\n')[0] ?? text).trim();
}
