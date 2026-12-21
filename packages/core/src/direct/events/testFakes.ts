/**
 * Test doubles for event-triggered sync: a hand-driven clock, a fake `fs.watch`, a fake `spawn`.
 * Shipped in `src` (not a `.test.ts`) so several test files can share it; nothing imports it at
 * runtime.
 */

import type { WatchFn, WatchHandleLike } from './localWatcher.js';
import type { ChildLike, ReadableLike, SpawnFn } from './ssh.js';
import type { EventClock, TimerHandle } from './timing.js';

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
  every?: number;
}

export class FakeClock implements EventClock {
  #now: number;
  #seq = 0;
  #timers: FakeTimer[] = [];

  constructor(start = 1_000_000) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const t: FakeTimer = { id: ++this.#seq, at: this.#now + Math.max(0, ms), fn };
    this.#timers.push(t);
    return { id: t.id };
  }

  clearTimeout(handle: TimerHandle): void {
    const id = (handle as { id: number }).id;
    this.#timers = this.#timers.filter((t) => t.id !== id);
  }

  setInterval(fn: () => void, ms: number): TimerHandle {
    const t: FakeTimer = { id: ++this.#seq, at: this.#now + ms, fn, every: ms };
    this.#timers.push(t);
    return { id: t.id };
  }

  clearInterval(handle: TimerHandle): void {
    this.clearTimeout(handle);
  }

  get pendingTimers(): number {
    return this.#timers.length;
  }

  /** Move time forward, firing every timer that falls due, in order. */
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      const next = this.#timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (next === undefined) break;
      // A timer overdue after `jump()` fires late, as a real one does after sleep — time never
      // runs backwards, and an interval fires once rather than catching up every missed tick.
      this.#now = Math.max(this.#now, next.at);
      if (next.every !== undefined) next.at = this.#now + next.every;
      else this.#timers = this.#timers.filter((t) => t !== next);
      next.fn();
    }
    this.#now = end;
  }

  /** Jump the wall clock without firing anything — a machine waking from sleep. */
  jump(ms: number): void {
    this.#now += ms;
  }
}

type Listener = (...args: never[]) => void;

class Emitter {
  readonly #listeners = new Map<string, Listener[]>();
  on(event: string, listener: Listener): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const l of this.#listeners.get(event) ?? []) (l as (...a: unknown[]) => void)(...args);
  }
}

export class FakeWatchHandle extends Emitter implements WatchHandleLike {
  closed = false;
  constructor(readonly listener: (eventType: string, filename: string | Buffer | null) => void) {
    super();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
  change(filename: string | null): void {
    this.listener('change', filename);
  }
  fail(message = 'EPERM'): void {
    this.emit('error', new Error(message));
  }
}

export function fakeWatch(): { watch: WatchFn; handles: FakeWatchHandle[]; failNext: { count: number } } {
  const handles: FakeWatchHandle[] = [];
  const failNext = { count: 0 };
  const watch: WatchFn = (_path, _options, listener) => {
    if (failNext.count > 0) {
      failNext.count--;
      throw new Error('ENOENT: no such file or directory, watch');
    }
    const h = new FakeWatchHandle(listener);
    handles.push(h);
    return h;
  };
  return { watch, handles, failNext };
}

class FakeStream extends Emitter implements ReadableLike {}

export class FakeChild extends Emitter implements ChildLike {
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  killed: (NodeJS.Signals | undefined)[] = [];
  exited = false;
  constructor(readonly command: string, readonly args: readonly string[]) {
    super();
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal);
    return true;
  }
  line(text: string): void {
    this.stdout.emit('data', Buffer.from(`${text}\n`));
  }
  err(text: string): void {
    this.stderr.emit('data', `${text}\n`);
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code, signal);
  }
}

export function fakeSpawn(onSpawn?: (child: FakeChild) => void): { spawn: SpawnFn; children: FakeChild[] } {
  const children: FakeChild[] = [];
  const spawn: SpawnFn = (command, args) => {
    const child = new FakeChild(command, args);
    children.push(child);
    onSpawn?.(child);
    return child;
  };
  return { spawn, children };
}

/** Let queued promise callbacks run. */
export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}
