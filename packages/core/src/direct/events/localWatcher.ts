/**
 * The local edge: a recursive `fs.watch` on a pair's local folder.
 *
 * Reliable on a local NTFS volume (the change journal backs `ReadDirectoryChangesW`); NOT usable on
 * a UNC path — libuv fails `watch` on every one of them (measured 2026-12-21), so the caller never
 * constructs this for one (see `watchesLocal`).
 *
 * A watcher is a hint, never the truth: an error, an unexpected close or a buffer overflow (Node
 * reports a `null` filename) re-arms with backoff and asks for ONE reconcile, because events may
 * have been lost in the gap. Losing an event therefore costs latency, never data.
 */

import { DEFAULT_EXCLUDES } from '../../vaults/types.js';
import { Backoff, type EventClock, type TimerHandle } from './timing.js';

export interface WatchHandleLike {
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  close(): void;
}

export type WatchFn = (
  path: string,
  options: { recursive: boolean; persistent: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => WatchHandleLike;

/**
 * Files rclone/bisync itself writes INSIDE the synced folder while it works. Every other bisync
 * artefact (listings, lock, `--workdir`) lives under the config root, not here — see `args.ts`.
 *
 *  - `*.partial` — rclone's in-flight download name (`<name>.<hash>.partial`), renamed on success.
 *  - `.rclone*`  — rclone's other temporaries and the `.rclone-conflict-*` default-exclude family.
 *  - `RCLONE_TEST` — the `--check-access` marker, (re)written on resync only.
 */
function isRcloneArtefact(segment: string): boolean {
  return segment.endsWith('.partial') || segment.startsWith('.rclone') || segment === 'RCLONE_TEST';
}

type GlobToken =
  | { k: 'lit'; c: string }
  | { k: 'one' }
  | { k: 'class'; test: (c: string) => boolean }
  | { k: 'star' }
  | { k: 'dstar' };

/** Patterns longer than this, or with more wildcards, are not used for watcher filtering. */
export const MAX_WATCH_GLOB_CHARS = 512;
export const MAX_WATCH_GLOB_WILDCARDS = 32;
/**
 * Budget for ALL of a pair's patterns together, in matcher states (tokens, summed over every brace
 * variant). The per-event cost is at most budget × path length, so this bounds the work one
 * `fs.watch` event can cause regardless of how many excludes a pair has. Patterns past the budget
 * are not used for filtering (the run still applies them; an unfiltered event costs one no-op run).
 */
export const WATCH_GLOB_STATE_BUDGET = 20_000;
/**
 * Hard cap on matcher steps for ONE watcher event, across all patterns. The static budget above
 * bounds states, but cost also scales with path length; this bounds the actual work. An event
 * that exhausts it is treated as a real change (one no-op sync), never as noise.
 */
export const WATCH_GLOB_STEPS_PER_EVENT = 400_000;

class StepBudgetExceeded extends Error {}
const MAX_BRACE_VARIANTS = 32;

/** `{a,b}` → every variant (no nesting; capped). `undefined` = unusable pattern. */
function expandBraces(p: string): string[] | undefined {
  const open = p.indexOf('{');
  if (open === -1) return [p];
  const close = p.indexOf('}', open);
  if (close === -1) return undefined;
  const out: string[] = [];
  for (const alt of p.slice(open + 1, close).split(',')) {
    const rest = expandBraces(p.slice(0, open) + alt + p.slice(close + 1));
    if (rest === undefined) return undefined;
    out.push(...rest);
    if (out.length > MAX_BRACE_VARIANTS) return undefined;
  }
  return out;
}

function tokenize(p: string): GlobToken[] | undefined {
  const tokens: GlobToken[] = [];
  let wildcards = 0;
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === '*') {
      // A run of `*` collapses to ONE token: `**` if any two are adjacent, else `*`. Adjacent
      // wildcard tokens add nothing a single one cannot match, only work.
      let j = i;
      while (p[j + 1] === '*') j++;
      const kind: 'star' | 'dstar' = j > i ? 'dstar' : 'star';
      i = j;
      const prev = tokens[tokens.length - 1];
      if (prev !== undefined && (prev.k === 'star' || prev.k === 'dstar')) {
        if (kind === 'dstar') tokens[tokens.length - 1] = { k: 'dstar' };
        continue;
      }
      tokens.push({ k: kind });
      wildcards++;
    } else if (c === '?') {
      tokens.push({ k: 'one' });
      wildcards++;
    } else if (c === '[') {
      const close = p.indexOf(']', i + 1);
      if (close === -1) return undefined;
      const body = p.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\');
      let rx: RegExp;
      try {
        // A single-character class: constant time per test, no backtracking possible.
        rx = new RegExp(`^[${body}]$`);
      } catch {
        return undefined;
      }
      tokens.push({ k: 'class', test: (ch) => ch !== '/' && rx.test(ch) });
      wildcards++;
      i = close;
    } else {
      tokens.push({ k: 'lit', c });
    }
  }
  return wildcards > MAX_WATCH_GLOB_WILDCARDS ? undefined : tokens;
}

/**
 * Match `path` against `tokens` by simulating the pattern as an NFA: one pass over the path, a set
 * of live pattern positions per character — O(pattern × path), never exponential. (The first
 * version compiled `**` to an unanchored `.*` RegExp; a pattern like `a**a**…**b` then took
 * seconds per event, synchronously, on the watcher's thread.)
 *
 * `anchored` = the pattern starts at the pair root; otherwise it may start at any `/` boundary.
 */
function matchTokens(
  tokens: readonly GlobToken[],
  path: string,
  anchored: boolean,
  steps: { left: number },
): boolean {
  const n = tokens.length;
  // Sparse state sets: only LIVE pattern positions are visited, stamped with a generation number
  // so a position is added at most once per character.
  const mark = new Uint32Array(n + 1);
  let gen = 1;
  const add = (list: number[], i: number): void => {
    if (mark[i] === gen) return;
    mark[i] = gen;
    list.push(i);
    const t = tokens[i];
    // ε-move: a wildcard may match nothing. (Runs of wildcards were collapsed, so this is shallow.)
    if (t !== undefined && (t.k === 'star' || t.k === 'dstar')) add(list, i + 1);
  };
  let cur: number[] = [];
  add(cur, 0);
  for (let pos = 0; pos < path.length; pos++) {
    const ch = path[pos] as string;
    gen++;
    const next: number[] = [];
    steps.left -= cur.length + 1;
    if (steps.left < 0) throw new StepBudgetExceeded();
    for (const i of cur) {
      const t = tokens[i];
      if (t === undefined) continue; // the accepting position consumes nothing
      switch (t.k) {
        case 'lit':
          if (t.c === ch) add(next, i + 1);
          break;
        case 'one':
          if (ch !== '/') add(next, i + 1);
          break;
        case 'class':
          if (t.test(ch)) add(next, i + 1);
          break;
        case 'star':
          if (ch !== '/') add(next, i);
          break;
        case 'dstar':
          add(next, i);
          break;
      }
    }
    if (!anchored && ch === '/') add(next, 0);
    cur = next;
    if (cur.length === 0 && anchored) return false;
  }
  return mark[n] === gen;
}

/**
 * Compile one rclone filter glob into a path predicate over a `/`-separated relative path.
 *
 * Approximate on purpose (it is only a noise filter for the watcher): `**` any run, `*` within a
 * segment, `?` one character, `{a,b}` alternation, `[...]` a character class. A leading `/`
 * anchors at the pair root; otherwise the pattern may match at any directory boundary — rclone's
 * rule. Over-long or wildcard-heavy patterns are skipped (`undefined`): an under-match costs one
 * no-op sync, never data, since the run itself applies the real filters.
 */
export function compileRcloneGlob(pattern: string): ((path: string) => boolean) | undefined {
  const compiled = compileWithCost(pattern);
  return compiled === undefined ? undefined : (path) => compiled.match(path, { left: Number.POSITIVE_INFINITY });
}

type StepMatcher = (path: string, steps: { left: number }) => boolean;

function compileWithCost(pattern: string): { match: StepMatcher; cost: number } | undefined {
  let p = pattern.trim();
  if (p.length === 0 || p.length > MAX_WATCH_GLOB_CHARS) return undefined;
  const anchored = p.startsWith('/');
  if (anchored) p = p.slice(1);
  const variants = expandBraces(p);
  if (variants === undefined) return undefined;
  const compiled: GlobToken[][] = [];
  for (const v of variants) {
    const tokens = tokenize(v);
    if (tokens === undefined) return undefined;
    compiled.push(tokens);
  }
  const cost = compiled.reduce((sum, tokens) => sum + tokens.length + 1, 0);
  return {
    match: (path, steps) => compiled.some((tokens) => matchTokens(tokens, path, anchored, steps)),
    cost,
  };
}

/**
 * Build the "is this watcher event noise?" predicate for one pair: rclone's own artefacts, the
 * default excludes and the pair's effective excludes. Without the latter, a folder holding an
 * excluded, constantly-written file (an application database) would retrigger forever.
 */
export function makeWatchIgnore(
  excludes: readonly string[],
  /** Called once, with how many patterns were left out (unusable or over the budget). */
  onSkipped?: (count: number) => void,
): (relativePath: string) => boolean {
  const patterns: StepMatcher[] = [];
  let spent = 0;
  let skipped = 0;
  for (const raw of [...DEFAULT_EXCLUDES, ...excludes]) {
    const compiled = raw.trim().length === 0 ? undefined : compileWithCost(raw);
    if (compiled === undefined || spent + compiled.cost > WATCH_GLOB_STATE_BUDGET) {
      if (raw.trim().length > 0) skipped++;
      continue;
    }
    spent += compiled.cost;
    patterns.push(compiled.match);
  }
  if (skipped > 0) onSkipped?.(skipped);
  return (relativePath: string) => {
    const rel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (rel.length === 0) return false;
    if (rel.split('/').some(isRcloneArtefact)) return true;
    const steps = { left: WATCH_GLOB_STEPS_PER_EVENT };
    try {
      return patterns.some((match) => match(rel, steps));
    } catch (err) {
      if (err instanceof StepBudgetExceeded) return false; // too costly to decide: count it as a change
      throw err;
    }
  };
}

export interface LocalWatcherOptions {
  path: string;
  watch: WatchFn;
  clock: EventClock;
  backoff?: Backoff;
  /** A handle that survived this long resets the backoff when it later fails. Default 60 s. */
  stableMs?: number;
  ignore: (relativePath: string) => boolean;
  /** A relevant change (or an overflow — `filename === null`). */
  onChange: () => void;
  /** Re-armed after a failure: events may have been lost in the gap, so reconcile once. */
  onRearmed: () => void;
  /** Watch failed; retrying in `retryInMs`. */
  onError: (err: Error, retryInMs: number) => void;
}

export class LocalWatcher {
  readonly #opts: LocalWatcherOptions;
  readonly #backoff: Backoff;
  readonly #stableMs: number;
  #handle: WatchHandleLike | undefined;
  #armedAt = 0;
  #retry: TimerHandle | undefined;
  #failedBefore = false;
  #stopped = true;

  constructor(options: LocalWatcherOptions) {
    this.#opts = options;
    this.#backoff = options.backoff ?? new Backoff();
    this.#stableMs = options.stableMs ?? 60_000;
  }

  get armed(): boolean {
    return this.#handle !== undefined;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#arm();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#retry !== undefined) this.#opts.clock.clearTimeout(this.#retry);
    this.#retry = undefined;
    const handle = this.#handle;
    this.#handle = undefined;
    try {
      handle?.close();
    } catch {
      // Already closed — nothing to release.
    }
  }

  #arm(): void {
    if (this.#stopped) return;
    let handle: WatchHandleLike;
    try {
      handle = this.#opts.watch(this.#opts.path, { recursive: true, persistent: false }, (_type, filename) =>
        this.#onEvent(handle, filename),
      );
    } catch (err) {
      this.#fail(undefined, err as Error);
      return;
    }
    this.#handle = handle;
    this.#armedAt = this.#opts.clock.now();
    handle.on('error', (err) => this.#fail(handle, err));
    handle.on('close', () => {
      if (this.#handle === handle) this.#fail(handle, new Error('watcher closed unexpectedly'));
    });
    if (this.#failedBefore) {
      this.#failedBefore = false;
      this.#opts.onRearmed();
    }
  }

  #onEvent(handle: WatchHandleLike, filename: string | Buffer | null): void {
    if (this.#stopped || this.#handle !== handle) return;
    // `null` = the OS dropped events (buffer overflow) — treat as "something changed".
    if (filename === null) {
      this.#opts.onChange();
      return;
    }
    const rel = typeof filename === 'string' ? filename : filename.toString('utf8');
    if (this.#opts.ignore(rel)) return;
    this.#opts.onChange();
  }

  #fail(handle: WatchHandleLike | undefined, err: Error): void {
    if (this.#stopped) return;
    if (handle !== undefined) {
      if (this.#handle !== handle) return; // a stale handle's late error
      this.#handle = undefined;
      try {
        handle.close();
      } catch {
        // ignore
      }
      if (this.#opts.clock.now() - this.#armedAt >= this.#stableMs) this.#backoff.reset();
    }
    this.#failedBefore = true;
    if (this.#retry !== undefined) return;
    const delay = this.#backoff.next();
    this.#opts.onError(err, delay);
    this.#retry = this.#opts.clock.setTimeout(() => {
      this.#retry = undefined;
      this.#arm();
    }, delay);
  }
}
