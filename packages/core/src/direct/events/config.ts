/**
 * Per-pair event configuration for a direct folder pair — the optional `events` block on a
 * `DirectDestination`.
 *
 * The design (vault `features/Event-Triggered-Sync.md`): edge-triggered HINTS start a run early,
 * level-triggered RECONCILIATION (bisync is idempotent) guarantees the result. A lost hint costs
 * latency, never data. An absent block means behaviour exactly as before this existed.
 *
 * Validation is strict on purpose: a typo'd key (`watchlocal`) accepted and ignored would leave a
 * user believing a folder is watched while it is only polled every six hours. So unknown keys are
 * refused, at both levels, and the same validator runs on the control API (throws) and on load
 * from disk (the block is dropped with a repair line — see `migrations.ts`).
 */

import { VaultValidationError } from '../../vaults/validation.js';

/** Remote edge: an outbound ssh session that blocks on `<command> wait <topic>`. */
export interface DirectPairHints {
  /** A direct target (the producer host) whose host/user/key/known_hosts the session reuses. */
  targetId: string;
  /** `^[a-z0-9][a-z0-9-]{0,62}$` — interpolated into a remote command line, so deliberately tiny. */
  topic: string;
  /** Remote program; default {@link DEFAULT_HINT_COMMAND}. Run as `<command> wait <topic>`. */
  command?: string;
}

/** Follow-up run on a remote host after a pair run that changed something. */
export interface DirectPairAfterChange {
  targetId: string;
  /** Passed to the remote login shell verbatim (one line). */
  command: string;
}

export interface DirectPairEvents {
  /** Watch the pair's local folder (`fs.watch`, recursive). Ignored for a UNC local path. */
  watchLocal?: boolean;
  hints?: DirectPairHints;
  afterChange?: DirectPairAfterChange;
  /**
   * Slow safety-net interval for a pair that has an edge (watcher or hints). REPLACES the normal
   * sync interval for that pair. Default {@link DEFAULT_SAFETY_INTERVAL_SEC}.
   */
  safetyIntervalSec?: number;
}

export const HINT_TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const DEFAULT_HINT_COMMAND = '~/.local/bin/lowhint';
export const DEFAULT_SAFETY_INTERVAL_SEC = 6 * 3600;
export const MIN_SAFETY_INTERVAL_SEC = 300;
export const MAX_SAFETY_INTERVAL_SEC = 7 * 24 * 3600;
export const MAX_EVENT_COMMAND_CHARS = 1024;

const EVENTS_KEYS = new Set(['watchLocal', 'hints', 'afterChange', 'safetyIntervalSec']);
const HINTS_KEYS = new Set(['targetId', 'topic', 'command']);
const AFTER_CHANGE_KEYS = new Set(['targetId', 'command']);

export interface DirectPairEventsValidationContext {
  /** True when `id` names a direct target on this device. */
  targetExists: (id: string) => boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rejectUnknownKeys(raw: Record<string, unknown>, allowed: Set<string>, field: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new VaultValidationError(field, `${field}: unknown key ${JSON.stringify(key)}.`);
    }
  }
}

function targetRef(value: unknown, field: string, ctx: DirectPairEventsValidationContext): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new VaultValidationError(field, `${field} must be a direct target id.`);
  }
  if (!ctx.targetExists(value)) {
    throw new VaultValidationError(field, `${field}: no direct target ${JSON.stringify(value)} on this device.`);
  }
  return value;
}

/**
 * A remote command line: one non-empty line, no control characters at all.
 *
 * Not trimmed into shape and not quoted: it IS a shell command line on the far side (that is the
 * feature), so the only thing this can guarantee is that it stays one line — a newline would let a
 * single config value smuggle a second command past anyone reading it in a settings file.
 */
export function assertEventCommand(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new VaultValidationError(field, `${field} must be a non-empty string.`);
  }
  if (value.length > MAX_EVENT_COMMAND_CHARS) {
    throw new VaultValidationError(field, `${field} is too long.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new VaultValidationError(field, `${field} must be a single line without control characters.`);
  }
  return value.trim();
}

/**
 * Validate an `events` block. Returns a fresh, normalised copy; throws `VaultValidationError`
 * (→ `bad_request`) on anything else.
 */
export function validateDirectPairEvents(
  raw: unknown,
  ctx: DirectPairEventsValidationContext,
  field = 'events',
): DirectPairEvents {
  if (!isRecord(raw)) throw new VaultValidationError(field, `${field} must be an object.`);
  rejectUnknownKeys(raw, EVENTS_KEYS, field);
  const out: DirectPairEvents = {};

  if (raw['watchLocal'] !== undefined) {
    if (typeof raw['watchLocal'] !== 'boolean') {
      throw new VaultValidationError(`${field}.watchLocal`, `${field}.watchLocal must be true or false.`);
    }
    out.watchLocal = raw['watchLocal'];
  }

  if (raw['hints'] !== undefined) {
    const hints = raw['hints'];
    const f = `${field}.hints`;
    if (!isRecord(hints)) throw new VaultValidationError(f, `${f} must be an object.`);
    rejectUnknownKeys(hints, HINTS_KEYS, f);
    const targetId = targetRef(hints['targetId'], `${f}.targetId`, ctx);
    const topic = hints['topic'];
    if (typeof topic !== 'string' || !HINT_TOPIC_RE.test(topic)) {
      throw new VaultValidationError(
        `${f}.topic`,
        `${f}.topic must match ${HINT_TOPIC_RE.source} (lower-case letters, digits, "-").`,
      );
    }
    out.hints = {
      targetId,
      topic,
      ...(hints['command'] !== undefined ? { command: assertEventCommand(hints['command'], `${f}.command`) } : {}),
    };
  }

  if (raw['afterChange'] !== undefined) {
    const after = raw['afterChange'];
    const f = `${field}.afterChange`;
    if (!isRecord(after)) throw new VaultValidationError(f, `${f} must be an object.`);
    rejectUnknownKeys(after, AFTER_CHANGE_KEYS, f);
    out.afterChange = {
      targetId: targetRef(after['targetId'], `${f}.targetId`, ctx),
      command: assertEventCommand(after['command'], `${f}.command`),
    };
  }

  if (raw['safetyIntervalSec'] !== undefined) {
    const v = raw['safetyIntervalSec'];
    if (
      typeof v !== 'number' ||
      !Number.isInteger(v) ||
      v < MIN_SAFETY_INTERVAL_SEC ||
      v > MAX_SAFETY_INTERVAL_SEC
    ) {
      throw new VaultValidationError(
        `${field}.safetyIntervalSec`,
        `${field}.safetyIntervalSec must be an integer between ${String(MIN_SAFETY_INTERVAL_SEC)} and ` +
          `${String(MAX_SAFETY_INTERVAL_SEC)} seconds.`,
      );
    }
    out.safetyIntervalSec = v;
  }

  return out;
}

/** `\\server\share` or `//server/share` — libuv's `fs.watch` fails on every UNC path (measured). */
export function isUncPath(path: string): boolean {
  return path.startsWith('\\\\') || path.startsWith('//');
}

/** Whether the local watcher can (and should) run for this pair. */
export function watchesLocal(events: DirectPairEvents | undefined, localPath: string): boolean {
  return events?.watchLocal === true && !isUncPath(localPath);
}

/**
 * True when the pair has at least one EDGE — a usable local watcher or a hint subscription. Only
 * then does the safety interval replace the normal one: a pair with nothing but an `afterChange`
 * hook has no early trigger, so stretching its interval to six hours would only make it slower.
 */
export function hasEventEdges(events: DirectPairEvents | undefined, localPath: string): boolean {
  return events?.hints !== undefined || watchesLocal(events, localPath);
}

/** The interval (seconds) the scheduler should use for an edge-carrying pair. */
export function safetyIntervalSecOf(events: DirectPairEvents | undefined): number {
  return events?.safetyIntervalSec ?? DEFAULT_SAFETY_INTERVAL_SEC;
}

/**
 * What a client may SEE of an `events` block: everything except the remote command lines. A
 * command is remote code execution on someone's host; status and responses travel to every
 * control-API client (tailnet ones included), so they carry only whether one is set.
 */
export interface DirectPairEventsInfo {
  watchLocal?: boolean;
  hints?: { targetId: string; topic: string; customCommand: boolean };
  afterChange?: { targetId: string; hasCommand: true };
  safetyIntervalSec?: number;
}

export function redactDirectPairEvents(events: DirectPairEvents): DirectPairEventsInfo {
  return {
    ...(events.watchLocal !== undefined ? { watchLocal: events.watchLocal } : {}),
    ...(events.hints !== undefined
      ? {
          hints: {
            targetId: events.hints.targetId,
            topic: events.hints.topic,
            customCommand: events.hints.command !== undefined,
          },
        }
      : {}),
    ...(events.afterChange !== undefined
      ? { afterChange: { targetId: events.afterChange.targetId, hasCommand: true as const } }
      : {}),
    ...(events.safetyIntervalSec !== undefined ? { safetyIntervalSec: events.safetyIntervalSec } : {}),
  };
}

/** True when an `events` value (unvalidated) tries to set a remote command line. */
export function eventsCarryCommand(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false;
  const r = raw as Record<string, unknown>;
  const hints = r['hints'];
  const after = r['afterChange'];
  return (
    (typeof hints === 'object' && hints !== null && 'command' in hints) ||
    (typeof after === 'object' && after !== null && 'command' in after)
  );
}
