import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { isDirect } from '../../folders/types.js';
import { SettingsStore } from '../../settings/SettingsStore.js';
import { loadDeviceDocument } from '../../settings/migrations.js';
import { DEVICE_SETTINGS_SCHEMA_VERSION } from '../../settings/types.js';
import { resultChangedFiles } from '../../sync/types.js';
import { VaultValidationError } from '../../vaults/validation.js';
import { DirectTargetManager } from '../DirectTargetManager.js';
import type { DirectTarget } from '../types.js';
import {
  DEFAULT_SAFETY_INTERVAL_SEC,
  hasEventEdges,
  isUncPath,
  safetyIntervalSecOf,
  validateDirectPairEvents,
} from './config.js';
import { AfterChangeThrottle, PairTrigger, WakeDetector, type EventSyncReason } from './coordinator.js';
import { eventsCarryCommand, redactDirectPairEvents } from './config.js';
import { DirectEventSync, type EventPairSpec } from './DirectEventSync.js';
import { HintSession } from './hintSession.js';
import { LocalWatcher, compileRcloneGlob, makeWatchIgnore } from './localWatcher.js';
import { SshConfigError, buildSshArgs, resolveSshBinary, runSshCommand } from './ssh.js';
import { FakeClock, fakeSpawn, fakeWatch, flushMicrotasks } from './testFakes.js';
import { Backoff, Debouncer } from './timing.js';

const noRandom = (): number => 0;

const HOST_TARGET: DirectTarget = {
  id: 'aaaaaaaa-0000-4000-8000-000000000001',
  displayName: 'producer',
  host: 'producer.example',
  sshUser: 'sync',
  sshKeyPath: '/keys/id_ed25519',
  knownHostsFile: '/cfg/known_hosts.d/producer',
  defaultRemoteBasePath: '',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const NAS_TARGET: DirectTarget = {
  ...HOST_TARGET,
  id: 'bbbbbbbb-0000-4000-8000-000000000002',
  displayName: 'nas',
  host: 'nas.example',
  knownHostsFile: '/cfg/known_hosts.d/nas',
};
const TARGETS = new Map([HOST_TARGET, NAS_TARGET].map((t) => [t.id, t]));
const ctx = { targetExists: (id: string) => TARGETS.has(id) };

// ── config validation ────────────────────────────────────────────────────────────────────────

void test('events: a full valid block is accepted and normalised', () => {
  const ev = validateDirectPairEvents(
    {
      watchLocal: true,
      hints: { targetId: HOST_TARGET.id, topic: 'music-inbox' },
      afterChange: { targetId: HOST_TARGET.id, command: ' systemctl --user start x.service ' },
      safetyIntervalSec: 3600,
    },
    ctx,
  );
  assert.deepEqual(ev, {
    watchLocal: true,
    hints: { targetId: HOST_TARGET.id, topic: 'music-inbox' },
    afterChange: { targetId: HOST_TARGET.id, command: 'systemctl --user start x.service' },
    safetyIntervalSec: 3600,
  });
});

void test('events: unknown keys are refused at both levels', () => {
  assert.throws(() => validateDirectPairEvents({ watchlocal: true }, ctx), VaultValidationError);
  assert.throws(
    () => validateDirectPairEvents({ hints: { targetId: HOST_TARGET.id, topic: 'a', extra: 1 } }, ctx),
    /unknown key "extra"/,
  );
  assert.throws(
    () => validateDirectPairEvents({ afterChange: { targetId: HOST_TARGET.id, command: 'x', shell: 'sh' } }, ctx),
    /unknown key "shell"/,
  );
});

void test('events: topic, target, command and interval are validated strictly', () => {
  const bad: unknown[] = [
    'not-an-object',
    { watchLocal: 'yes' },
    { hints: { targetId: HOST_TARGET.id, topic: 'Music' } },
    { hints: { targetId: HOST_TARGET.id, topic: '-leading' } },
    { hints: { targetId: HOST_TARGET.id, topic: 'a;rm -rf /' } },
    { hints: { targetId: HOST_TARGET.id, topic: 'a'.repeat(64) } },
    { hints: { targetId: 'no-such-target', topic: 'ok' } },
    { hints: { targetId: HOST_TARGET.id, topic: 'ok', command: '' } },
    { afterChange: { targetId: HOST_TARGET.id, command: 'one\ntwo' } },
    { afterChange: { targetId: HOST_TARGET.id, command: 'one\rtwo' } },
    { afterChange: { targetId: HOST_TARGET.id, command: '   ' } },
    { afterChange: { targetId: HOST_TARGET.id } },
    { safetyIntervalSec: 10 },
    { safetyIntervalSec: 3600.5 },
    { safetyIntervalSec: '3600' },
  ];
  for (const raw of bad) {
    assert.throws(() => validateDirectPairEvents(raw, ctx), VaultValidationError, JSON.stringify(raw));
  }
  assert.ok(validateDirectPairEvents({ hints: { targetId: HOST_TARGET.id, topic: 'a'.repeat(63) } }, ctx));
});

void test('events: edges, UNC and the safety interval', () => {
  assert.equal(isUncPath('\\\\server\\share\\x'), true);
  assert.equal(isUncPath('//server/share'), true);
  assert.equal(isUncPath('C:\\Music'), false);
  assert.equal(hasEventEdges(undefined, 'C:\\Music'), false);
  assert.equal(hasEventEdges({ watchLocal: true }, 'C:\\Music'), true);
  assert.equal(hasEventEdges({ watchLocal: true }, '\\\\nas\\share'), false, 'UNC watch is no edge');
  assert.equal(hasEventEdges({ afterChange: { targetId: 'x', command: 'y' } }, 'C:\\Music'), false);
  assert.equal(hasEventEdges({ hints: { targetId: 'x', topic: 'y' } }, '\\\\nas\\share'), true);
  assert.equal(safetyIntervalSecOf({}), DEFAULT_SAFETY_INTERVAL_SEC);
  assert.equal(safetyIntervalSecOf({ safetyIntervalSec: 900 }), 900);
});

// ── timing ───────────────────────────────────────────────────────────────────────────────────

void test('debouncer: fires once after the quiet window', () => {
  const clock = new FakeClock();
  const fired: string[][] = [];
  const d = new Debouncer<string>({ quietMs: 5_000, maxWaitMs: 60_000, clock, fire: (r) => fired.push(r) });
  d.push('a');
  clock.advance(3_000);
  d.push('b');
  d.push('a');
  clock.advance(4_999);
  assert.equal(fired.length, 0);
  clock.advance(1);
  assert.deepEqual(fired, [['a', 'b']]);
  clock.advance(60_000);
  assert.equal(fired.length, 1);
});

void test('debouncer: continuous pushes still fire at max wait', () => {
  const clock = new FakeClock();
  const firedAt: number[] = [];
  const start = clock.now();
  const d = new Debouncer<string>({
    quietMs: 5_000,
    maxWaitMs: 60_000,
    clock,
    fire: () => firedAt.push(clock.now() - start),
  });
  for (let t = 0; t < 130_000; t += 1_000) {
    d.push('x');
    clock.advance(1_000);
  }
  assert.deepEqual(firedAt.slice(0, 2), [60_000, 120_000]);
});

void test('backoff: exponential, capped at 5 min, jitter only shortens, reset restarts', () => {
  const b = new Backoff({ random: noRandom });
  const seq = Array.from({ length: 11 }, () => b.next());
  assert.deepEqual(seq, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000]);
  b.reset();
  assert.equal(b.next(), 1_000);
  const jittered = new Backoff({ random: () => 1, jitter: 0.2 });
  assert.equal(jittered.next(), 800);
});

// ── in-flight collapse ───────────────────────────────────────────────────────────────────────

function makeTrigger(
  clock: FakeClock,
  minLaunchGapMs = 0,
): {
  trigger: PairTrigger;
  launches: EventSyncReason[][];
  busy: { value: boolean };
} {
  const launches: EventSyncReason[][] = [];
  const busy = { value: false };
  const trigger = new PairTrigger({
    clock,
    minLaunchGapMs,
    isBusy: () => busy.value,
    launch: (reasons) => {
      launches.push(reasons);
      busy.value = true;
    },
  });
  return { trigger, launches, busy };
}

void test('in-flight collapse: triggers during a run become exactly one rerun', () => {
  const clock = new FakeClock();
  const { trigger, launches, busy } = makeTrigger(clock);
  trigger.trigger('hint');
  clock.advance(5_000);
  assert.deepEqual(launches, [['hint']]);
  // Lots happens while the job runs (incl. its own local writes).
  for (let i = 0; i < 20; i++) {
    trigger.trigger(i % 2 === 0 ? 'local-change' : 'hint');
    clock.advance(1_000);
  }
  clock.advance(10_000);
  assert.equal(launches.length, 1, 'nothing starts while busy');
  assert.equal(trigger.dirty, true);
  busy.value = false;
  trigger.jobFinished();
  assert.equal(launches.length, 2);
  assert.equal(launches[1]?.[0], 'follow-up');
  // The rerun is a no-op and writes nothing: no more triggers → converged.
  busy.value = false;
  trigger.jobFinished();
  clock.advance(120_000);
  assert.equal(launches.length, 2);
});

void test('in-flight collapse: a job that ends with nothing pending runs nothing more', () => {
  const clock = new FakeClock();
  const { trigger, launches, busy } = makeTrigger(clock);
  trigger.trigger('startup');
  clock.advance(5_000);
  busy.value = false;
  trigger.jobFinished();
  assert.equal(launches.length, 1);
});

void test('in-flight collapse: a scheduled/manual job in progress also absorbs triggers', () => {
  const clock = new FakeClock();
  const { trigger, launches, busy } = makeTrigger(clock);
  busy.value = true; // someone else's job
  trigger.trigger('local-change');
  clock.advance(5_000);
  assert.equal(launches.length, 0);
  busy.value = false;
  trigger.jobFinished();
  assert.deepEqual(launches, [['follow-up', 'local-change']]);
});

void test('in-flight collapse: a pending debounce is folded into the follow-up run', () => {
  const clock = new FakeClock();
  const { trigger, launches, busy } = makeTrigger(clock);
  busy.value = true;
  trigger.trigger('hint');
  clock.advance(5_000); // fires while busy → dirty
  trigger.trigger('local-change'); // still debouncing when the job ends
  busy.value = false;
  trigger.jobFinished();
  clock.advance(60_000);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0], ['follow-up', 'hint', 'local-change']);
});

void test('in-flight collapse: a job that appears while the launcher awaits is not a lost trigger', async () => {
  const clock = new FakeClock();
  const busy = { value: false };
  const launches: EventSyncReason[][] = [];
  let answer: 'busy' | 'started' = 'busy';
  const trigger = new PairTrigger({
    clock,
    minLaunchGapMs: 0,
    isBusy: () => busy.value,
    launch: async (reasons) => {
      launches.push(reasons);
      // The launcher awaited I/O, and meanwhile the scheduler started a run of the same pair.
      if (answer === 'busy') busy.value = true;
      return answer;
    },
  });
  trigger.trigger('hint');
  clock.advance(5_000);
  await flushMicrotasks();
  assert.equal(trigger.dirty, true, 'the trigger rides on the job that beat it');
  answer = 'started';
  busy.value = false;
  trigger.jobFinished({ ok: true });
  assert.deepEqual(launches[1], ['follow-up', 'hint']);
});

void test('failure backoff: failing runs defer (never drop) later triggers, success clears it', () => {
  const clock = new FakeClock();
  const { trigger, launches, busy } = makeTrigger(clock);
  trigger.trigger('local-change');
  clock.advance(5_000);
  assert.equal(launches.length, 1);
  busy.value = false;
  trigger.jobFinished({ ok: false }); // far end unreachable
  // A stream of local changes: nothing runs inside the 30 s window, one run when it ends.
  for (let i = 0; i < 6; i++) {
    trigger.trigger('local-change');
    clock.advance(4_000);
  }
  assert.equal(launches.length, 1);
  clock.advance(10_000);
  assert.equal(launches.length, 2, 'deferred run at the end of the window');
  busy.value = false;
  trigger.jobFinished({ ok: false }); // 2nd failure → 60 s window
  trigger.trigger('hint');
  clock.advance(59_000);
  assert.equal(launches.length, 2);
  clock.advance(1_000);
  assert.equal(launches.length, 3);
  busy.value = false;
  trigger.jobFinished({ ok: true });
  trigger.trigger('hint');
  clock.advance(5_000);
  assert.equal(launches.length, 4, 'success clears the backoff');
  // A cancelled run is not a failure.
  busy.value = false;
  trigger.jobFinished({ ok: false, cancelled: true });
  trigger.trigger('hint');
  clock.advance(5_000);
  assert.equal(launches.length, 5);
});

void test('in-flight collapse: a rejected launch is reported and not retried', async () => {
  const clock = new FakeClock();
  const errors: unknown[] = [];
  let calls = 0;
  const trigger = new PairTrigger({
    clock,
    isBusy: () => false,
    launch: () => {
      calls++;
      return Promise.reject(new Error('precondition'));
    },
    onError: (e) => errors.push(e),
  });
  trigger.trigger('hint');
  clock.advance(5_000);
  await flushMicrotasks();
  clock.advance(600_000);
  assert.equal(calls, 1);
  assert.equal(errors.length, 1);
});

// ── after-change throttle ────────────────────────────────────────────────────────────────────

void test('after-change: a burst runs at most once per 10 s and never concurrently', async () => {
  const clock = new FakeClock();
  const starts: number[] = [];
  let release: (() => void) | undefined;
  const throttle = new AfterChangeThrottle({
    clock,
    run: () => {
      starts.push(clock.now());
      return new Promise<void>((r) => {
        release = r;
      });
    },
  });
  throttle.request();
  throttle.request();
  throttle.request();
  assert.equal(starts.length, 1);
  clock.advance(20_000); // still running → no second start
  assert.equal(starts.length, 1);
  release?.();
  await flushMicrotasks();
  assert.equal(starts.length, 2, 'the remembered request runs once the first finished');
  release?.();
  await flushMicrotasks();
  assert.equal(starts.length, 2, 'three requests → two runs, not three');
  throttle.request();
  await flushMicrotasks();
  assert.equal(starts.length, 2, 'inside the 10 s window');
  clock.advance(10_000);
  await flushMicrotasks();
  assert.equal(starts.length, 3);
});

void test('after-change: a failing hook is not retried', async () => {
  const clock = new FakeClock();
  let runs = 0;
  const errors: unknown[] = [];
  const throttle = new AfterChangeThrottle({
    clock,
    run: () => {
      runs++;
      return Promise.reject(new Error('boom'));
    },
    onError: (e) => errors.push(e),
  });
  throttle.request();
  await flushMicrotasks();
  clock.advance(600_000);
  await flushMicrotasks();
  assert.equal(runs, 1);
  assert.equal(errors.length, 1);
});

void test('wake detector: a wall-clock jump reports a resume', () => {
  const clock = new FakeClock();
  const wakes: number[] = [];
  const w = new WakeDetector({ clock, onWake: (gap) => wakes.push(gap) });
  w.start();
  clock.advance(60_000);
  assert.equal(wakes.length, 0);
  clock.jump(3_600_000);
  clock.advance(10_000);
  assert.equal(wakes.length, 1);
  assert.ok((wakes[0] ?? 0) >= 3_600_000);
  w.stop();
});

// ── local watcher ────────────────────────────────────────────────────────────────────────────

void test('watch ignore: rclone artefacts, default excludes and pair excludes are noise', () => {
  const ignore = makeWatchIgnore(['*.db-journal', '/Engine Library/**', 'cache/**']);
  for (const p of [
    'music\\track.mp3.1a2b3c4d.partial',
    '.rclone-tmp-123',
    'RCLONE_TEST',
    'sub/Thumbs.db',
    'desktop.ini',
    'Engine Library/Database2/m.db',
    'Engine Library\\Database2\\m.db',
    'deep/m.db-journal',
    'a/cache/x.bin',
  ]) {
    assert.equal(ignore(p), true, p);
  }
  for (const p of ['music_new/track.mp3', 'x/Engine Library/y.txt', 'track.partial.mp3', 'cache.txt']) {
    assert.equal(ignore(p), false, p);
  }
});

void test('local watcher: relevant changes trigger, noise and a stopped watcher do not', () => {
  const clock = new FakeClock();
  const { watch, handles } = fakeWatch();
  let changes = 0;
  const w = new LocalWatcher({
    path: 'C:\\data',
    watch,
    clock,
    ignore: makeWatchIgnore([]),
    onChange: () => changes++,
    onRearmed: () => undefined,
    onError: () => undefined,
  });
  w.start();
  handles[0]?.change('a.txt.abcd.partial');
  assert.equal(changes, 0);
  handles[0]?.change('a.txt');
  assert.equal(changes, 1);
  handles[0]?.change(null); // overflow: events were dropped
  assert.equal(changes, 2);
  w.stop();
  assert.equal(handles[0]?.closed, true);
  handles[0]?.change('b.txt');
  assert.equal(changes, 2);
});

void test('local watcher: an error re-arms with backoff and asks for one reconcile', () => {
  const clock = new FakeClock();
  const { watch, handles, failNext } = fakeWatch();
  let rearmed = 0;
  const retries: number[] = [];
  const w = new LocalWatcher({
    path: 'C:\\data',
    watch,
    clock,
    backoff: new Backoff({ random: noRandom }),
    ignore: () => false,
    onChange: () => undefined,
    onRearmed: () => rearmed++,
    onError: (_e, ms) => retries.push(ms),
  });
  w.start();
  failNext.count = 2; // the folder is briefly gone
  handles[0]?.fail();
  assert.equal(w.armed, false);
  clock.advance(1_000); // retry 1 fails
  clock.advance(2_000); // retry 2 fails
  clock.advance(4_000); // retry 3 succeeds
  assert.deepEqual(retries, [1_000, 2_000, 4_000]);
  assert.equal(w.armed, true);
  assert.equal(handles.length, 2);
  assert.equal(rearmed, 1, 'exactly one reconcile after the gap');
  w.stop();
  assert.equal(clock.pendingTimers, 0);
});

// ── hint session ─────────────────────────────────────────────────────────────────────────────

function makeSession(clock: FakeClock, opts: { stableMs?: number } = {}) {
  const { spawn, children } = fakeSpawn();
  const hints: ('first' | 'hint')[] = [];
  const ends: { reason: string; retryInMs: number; stderr: string[] }[] = [];
  const session = new HintSession({
    binary: 'ssh',
    args: ['--', 'u@h', 'cmd', 'wait', 't'],
    spawn,
    clock,
    backoff: new Backoff({ random: noRandom }),
    ...(opts.stableMs !== undefined ? { stableMs: opts.stableMs } : {}),
    onHint: (kind) => hints.push(kind),
    onSessionEnd: (info) => ends.push(info),
  });
  return { session, children, hints, ends };
}

void test('hint session: first line after connect always counts, later hints count, pings do not', () => {
  const clock = new FakeClock();
  const { session, children, hints } = makeSession(clock);
  session.start();
  assert.equal(children.length, 1);
  children[0]?.line('hint 41');
  assert.deepEqual(hints, ['first']);
  assert.equal(session.state, 'connected');
  children[0]?.line('ping');
  children[0]?.line('garbage that is not protocol');
  children[0]?.line('hint 42');
  assert.deepEqual(hints, ['first', 'hint']);
  // Partial lines across chunks, CRLF.
  children[0]?.stdout.emit('data', 'hi');
  children[0]?.stdout.emit('data', 'nt 43\r\n');
  assert.deepEqual(hints, ['first', 'hint', 'hint']);
  // Reconnect: the first line counts again even with the same seq.
  children[0]?.exit(255);
  clock.advance(1_000);
  assert.equal(children.length, 2);
  children[1]?.line('hint 43');
  assert.deepEqual(hints, ['first', 'hint', 'hint', 'first']);
  session.stop();
});

void test('hint session: 60 s of silence kills and reconnects', () => {
  const clock = new FakeClock();
  const { session, children, ends } = makeSession(clock);
  session.start();
  children[0]?.line('hint 1');
  for (let i = 0; i < 5; i++) {
    clock.advance(20_000);
    children[0]?.line('ping');
  }
  assert.equal(children[0]?.killed.length, 0, 'pings keep it alive');
  clock.advance(60_000);
  assert.deepEqual(children[0]?.killed, ['SIGTERM']);
  children[0]?.exit(null, 'SIGTERM');
  assert.match(ends[0]?.reason ?? '', /no line for 60 s/);
  clock.advance(ends[0]?.retryInMs ?? 0);
  assert.equal(children.length, 2);
  session.stop();
});

void test('hint session: a child that never exits after kill is abandoned with SIGKILL, never duplicated', () => {
  const clock = new FakeClock();
  const { session, children } = makeSession(clock);
  session.start();
  clock.advance(60_000); // silent from the start
  assert.deepEqual(children[0]?.killed, ['SIGTERM']);
  clock.advance(4_999);
  assert.equal(children.length, 1, 'no second child while the first may still be alive');
  clock.advance(1);
  assert.deepEqual(children[0]?.killed, ['SIGTERM', 'SIGKILL']);
  clock.advance(1_000);
  assert.equal(children.length, 2);
  session.stop();
});

void test('hint session: exits back off exponentially; a quick exit after one line does NOT reset it', () => {
  const clock = new FakeClock();
  const { session, children, ends } = makeSession(clock);
  session.start();
  // A missing remote program: ssh connects, maybe prints one line, exits 127 immediately.
  for (let i = 0; i < 6; i++) {
    const child = children[children.length - 1];
    if (i === 2) child?.line('hint 5');
    child?.exit(127);
    clock.advance(ends[ends.length - 1]?.retryInMs ?? 0);
  }
  assert.deepEqual(
    ends.map((e) => e.retryInMs),
    [1_000, 2_000, 4_000, 8_000, 16_000, 32_000],
  );
  assert.equal(children.length, 7);
  session.stop();
});

void test('hint session: a session that was up and talking for a while resets the backoff', () => {
  const clock = new FakeClock();
  const { session, children, ends } = makeSession(clock);
  session.start();
  children[0]?.exit(255);
  clock.advance(1_000);
  children[1]?.exit(255);
  clock.advance(2_000);
  assert.deepEqual(ends.map((e) => e.retryInMs), [1_000, 2_000]);
  children[2]?.line('hint 9');
  for (let i = 0; i < 4; i++) {
    clock.advance(20_000);
    children[2]?.line('ping');
  }
  children[2]?.exit(255);
  assert.equal(ends[2]?.retryInMs, 1_000);
  session.stop();
});

void test('hint session: stderr is captured for the log, stop() kills and never reconnects', () => {
  const clock = new FakeClock();
  const { session, children, ends } = makeSession(clock);
  session.start();
  children[0]?.err('Host key verification failed.');
  children[0]?.exit(255);
  assert.deepEqual(ends[0]?.stderr, ['Host key verification failed.']);
  clock.advance(1_000);
  assert.equal(children.length, 2);
  session.stop();
  assert.equal(children[1]?.killed.length, 1);
  children[1]?.exit(null, 'SIGTERM');
  clock.advance(3_600_000);
  assert.equal(children.length, 2);
  assert.equal(clock.pendingTimers, 0);
});

void test('hint session: output during the kill grace never postpones the SIGKILL', () => {
  const clock = new FakeClock();
  const { session, children, hints } = makeSession(clock);
  session.start();
  clock.advance(60_000); // silence → SIGTERM
  for (let i = 0; i < 10; i++) {
    children[0]?.line('hint 99'); // a child that ignores SIGTERM and keeps talking
    clock.advance(1_000);
  }
  assert.deepEqual(children[0]?.killed, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(hints, [], 'nothing it says while dying counts');
  session.stop();
});

void test('hint session: an overlong line is a protocol error', () => {
  const clock = new FakeClock();
  const { session, children } = makeSession(clock);
  session.start();
  children[0]?.stdout.emit('data', 'x'.repeat(1_000));
  assert.deepEqual(children[0]?.killed, ['SIGTERM']);
  session.stop();
});

// ── ssh argv ─────────────────────────────────────────────────────────────────────────────────

void test('ssh args: hardened options, pinned host key, destination after --', () => {
  const args = buildSshArgs({ ...HOST_TARGET, port: 2222 }, ['~/.local/bin/hint-cmd', 'wait', 'music-inbox'], {
    platform: 'linux',
  });
  const opts = args.filter((_a, i) => args[i - 1] === '-o');
  for (const o of [
    'IdentitiesOnly=yes',
    'UserKnownHostsFile="/cfg/known_hosts.d/producer"',
    'GlobalKnownHostsFile="/cfg/known_hosts.d/producer"',
    'PreferredAuthentications=publickey',
    'ControlPath=none',
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    'BatchMode=yes',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=3',
  ]) {
    assert.ok(opts.includes(o), o);
  }
  assert.deepEqual(args.slice(0, 5), ['-F', 'none', '-T', '-i', '/keys/id_ed25519']);
  const dd = args.indexOf('--');
  assert.deepEqual(args.slice(dd), ['--', 'sync@producer.example', '~/.local/bin/hint-cmd', 'wait', 'music-inbox']);
  assert.deepEqual(args.slice(dd - 2, dd), ['-p', '2222']);
});

void test('ssh args: injection-shaped hosts, users, paths and commands are refused', () => {
  const cases: Record<string, string | undefined>[] = [
    { host: '-oProxyCommand=calc' },
    { host: 'a b' },
    { host: 'user@host' },
    { sshUser: '-oProxyCommand=x' },
    { sshUser: 'a@b' },
    { sshUser: 'a b' },
    { knownHostsFile: undefined },
    { knownHostsFile: '/cfg/%h' },
    { sshKeyPath: '/keys/${HOME}/k' },
    { sshKeyPath: '/keys/"k' },
  ];
  for (const c of cases) {
    const t = { ...HOST_TARGET, ...c } as DirectTarget;
    if ('knownHostsFile' in c && c['knownHostsFile'] === undefined) delete (t as Partial<DirectTarget>).knownHostsFile;
    assert.throws(() => buildSshArgs(t, ['x']), SshConfigError, JSON.stringify(c));
  }
  assert.throws(() => buildSshArgs(HOST_TARGET, ['a\nb']), SshConfigError);
  assert.throws(() => buildSshArgs(HOST_TARGET, []), SshConfigError);
});

void test('ssh args: Windows paths use forward slashes, a spaced known_hosts path is quoted', () => {
  const args = buildSshArgs(
    { ...HOST_TARGET, sshKeyPath: 'C:\\Users\\a b\\.ssh\\k', knownHostsFile: 'C:\\Users\\a b\\kh' },
    ['cmd'],
    { platform: 'win32' },
  );
  assert.equal(args[args.indexOf('-i') + 1], 'C:/Users/a b/.ssh/k');
  assert.ok(args.includes('UserKnownHostsFile="C:/Users/a b/kh"'));
  // `'` and `#` are special to OpenSSH's option splitter too — the value is always quoted.
  const odd = buildSshArgs({ ...HOST_TARGET, knownHostsFile: "/home/o'brien/#kh" }, ['cmd'], { platform: 'linux' });
  assert.ok(odd.includes(`UserKnownHostsFile="/home/o'brien/#kh"`));
});

void test('ssh binary: env override, then a fixed system location, never PATH', () => {
  assert.equal(resolveSshBinary({ SCRAMBLESYNC_SSH_PATH: 'D:\\ssh.exe' }, 'win32', () => true), 'D:\\ssh.exe');
  assert.equal(
    resolveSshBinary({ SystemRoot: 'C:\\Windows' }, 'win32', () => true),
    join('C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'),
  );
  // Never a PATH lookup: no client at a fixed place = none (events log it and stay off).
  assert.equal(resolveSshBinary({}, 'win32', () => false), undefined);
  assert.equal(resolveSshBinary({}, 'linux', (p) => p === '/usr/bin/ssh'), '/usr/bin/ssh');
  assert.equal(resolveSshBinary({}, 'linux', () => false), undefined);
});

void test('runSshCommand: captures output, kills on timeout, never rejects', async () => {
  const clock = new FakeClock();
  const ok = fakeSpawn((child) => {
    queueMicrotask(() => {
      child.line('started');
      child.exit(0);
    });
  });
  const res = await runSshCommand(ok.spawn, 'ssh', ['x'], 30_000, clock);
  assert.equal(res.code, 0);
  assert.deepEqual(res.stdout, ['started']);

  const hung = fakeSpawn();
  const p = runSshCommand(hung.spawn, 'ssh', ['x'], 30_000, clock);
  clock.advance(30_000);
  const r2 = await p;
  assert.equal(r2.timedOut, true);
  assert.deepEqual(hung.children[0]?.killed, ['SIGKILL']);

  const r3 = await runSshCommand(
    () => {
      throw new Error('ENOENT');
    },
    'ssh',
    ['x'],
    30_000,
    clock,
  );
  assert.equal(r3.spawnError, 'ENOENT');
});

void test('resultChangedFiles: only a run that moved something counts', () => {
  assert.equal(resultChangedFiles({}), false);
  assert.equal(resultChangedFiles({ changes: { transfers: 0, deletes: 0, deletedDirs: 0, renames: 0 } }), false);
  assert.equal(resultChangedFiles({ changes: { transfers: 1, deletes: 0, deletedDirs: 0, renames: 0 } }), true);
  assert.equal(resultChangedFiles({ changes: { transfers: 0, deletes: 2, deletedDirs: 0, renames: 0 } }), true);
  assert.equal(resultChangedFiles({ changes: { transfers: 0, deletes: 0, deletedDirs: 0, renames: 1 } }), true);
});

// ── the orchestrator ─────────────────────────────────────────────────────────────────────────

function harness(specs: EventPairSpec[]) {
  const clock = new FakeClock();
  const w = fakeWatch();
  const s = fakeSpawn();
  const launches: { pairId: string; reasons: EventSyncReason[] }[] = [];
  const activity: string[] = [];
  const busy = new Set<string>();
  const state = { specs };
  const flips: string[] = [];
  const sync = new DirectEventSync({
    ports: {
      pairs: () => state.specs,
      target: (id) => TARGETS.get(id),
      isBusy: (id) => busy.has(id),
      launch: (_t, pairId, reasons) => {
        launches.push({ pairId, reasons });
        busy.add(pairId);
      },
      activity: (level, _t, _p, message) => activity.push(`${level}: ${message}`),
      edgesChanged: (_t, pairId, live) => flips.push(`${pairId}:${String(live)}`),
    },
    clock,
    watch: w.watch,
    spawn: s.spawn,
    sshBinary: 'ssh',
    platform: 'linux',
    random: noRandom,
    minLaunchGapMs: 0,
  });
  return { clock, w, s, launches, activity, busy, sync, state, flips };
}

const PAIR: EventPairSpec = {
  targetId: NAS_TARGET.id,
  pairId: 'pair-1',
  localPath: '/data/library',
  excludes: [],
  enabled: true,
  events: {
    watchLocal: true,
    hints: { targetId: HOST_TARGET.id, topic: 'music-inbox' },
    afterChange: { targetId: HOST_TARGET.id, command: 'systemctl --user start refresh.service' },
  },
};

void test('orchestrator: no events block means nothing is watched, spawned or launched', () => {
  const h = harness([]);
  h.sync.start();
  h.clock.advance(3_600_000);
  assert.equal(h.w.handles.length, 0);
  assert.equal(h.s.children.length, 0);
  assert.equal(h.launches.length, 0);
  assert.equal(h.sync.hasEdges('pair-1'), false);
  h.sync.stop();
});

void test('orchestrator: start reconciles once, local change and hint each start a debounced run', () => {
  const h = harness([PAIR]);
  h.sync.start();
  assert.equal(h.w.handles.length, 1);
  assert.equal(h.s.children.length, 1);
  assert.deepEqual(h.s.children[0]?.args.slice(-4), ['sync@producer.example', '~/.local/bin/lowhint', 'wait', 'music-inbox']);
  assert.equal(h.sync.hasEdges('pair-1'), false, 'hints configured but not heard from yet');
  h.s.children[0]?.line('hint 7'); // the first line after connect
  assert.equal(h.sync.hasEdges('pair-1'), true, 'watcher armed AND hints live');
  assert.deepEqual(h.flips, ['pair-1:true']);
  h.clock.advance(5_000);
  assert.deepEqual(h.launches, [{ pairId: 'pair-1', reasons: ['startup', 'reconnect'] }]);
  assert.ok(h.activity.some((a) => a.includes('Hint subscription connected')));

  // Job ends, no changes → no hook, nothing pending.
  h.busy.delete('pair-1');
  h.sync.jobFinished('pair-1', { ok: true, changed: false });
  assert.equal(h.s.children.length, 1, 'no after-change ssh for an unchanged run');

  h.w.handles[0]?.change('music_new/a.mp3');
  h.clock.advance(5_000);
  assert.deepEqual(h.launches[1]?.reasons, ['local-change']);
  h.busy.delete('pair-1');
  h.sync.jobFinished('pair-1', { ok: true, changed: true });
  assert.equal(h.s.children.length, 2, 'after-change ssh spawned');
  assert.equal(h.s.children[1]?.args[h.s.children[1].args.length - 1], 'systemctl --user start refresh.service');

  h.s.children[0]?.line('hint 8');
  h.clock.advance(5_000);
  assert.deepEqual(h.launches[2]?.reasons, ['hint']);
  h.sync.stop();
});

void test('orchestrator: the after-change hook never runs for a failed run', () => {
  const h = harness([PAIR]);
  h.sync.start();
  h.sync.jobFinished('pair-1', { ok: false, changed: true });
  assert.equal(h.s.children.length, 1);
  h.sync.stop();
});

void test('orchestrator: a UNC folder is never watched', () => {
  const h = harness([{ ...PAIR, localPath: '\\\\nas\\share\\lib', events: { watchLocal: true } }]);
  h.sync.start();
  assert.equal(h.w.handles.length, 0);
  assert.equal(h.sync.hasEdges('pair-1'), false);
  assert.ok(h.activity.some((a) => a.includes('UNC')));
  h.clock.advance(60_000);
  assert.equal(h.launches.length, 0);
  h.sync.stop();
});

void test('orchestrator: a disabled pair is not armed; a config change restarts only that pair', () => {
  const other: EventPairSpec = { ...PAIR, pairId: 'pair-2', events: { watchLocal: true } };
  const h = harness([{ ...PAIR, enabled: false }, other]);
  h.sync.start();
  assert.equal(h.s.children.length, 0);
  assert.equal(h.w.handles.length, 1);
  h.state.specs = [PAIR, other];
  h.sync.refresh();
  assert.equal(h.s.children.length, 1);
  assert.equal(h.w.handles.length, 2);
  assert.equal(h.w.handles[0]?.closed, false, 'the unchanged pair kept its watcher');
  h.state.specs = [other];
  h.sync.refresh();
  assert.equal(h.s.children[0]?.killed.length, 1, 'removed pair: hint session stopped');
  assert.equal(h.w.handles[1]?.closed, true);
  h.sync.stop();
  assert.equal(h.w.handles[0]?.closed, true);
});

void test('orchestrator: resume from sleep reconciles every edge pair', () => {
  const h = harness([{ ...PAIR, events: { watchLocal: true } }]);
  h.sync.start();
  h.clock.advance(5_000);
  h.busy.delete('pair-1');
  h.sync.jobFinished('pair-1', { ok: true, changed: false });
  h.clock.jump(8 * 3_600_000);
  h.clock.advance(10_000);
  h.clock.advance(5_000);
  assert.deepEqual(h.launches[1]?.reasons, ['resume']);
  h.sync.stop();
});

void test('orchestrator: start-up reconciles are spread out, not all in one second', () => {
  const h = harness([PAIR, { ...PAIR, pairId: 'pair-2', events: { watchLocal: true } }]);
  // Rebuild with a real spread: pair 1 at 0 s, pair 2 at ~8 s.
  h.sync.stop();
  let n = 0;
  const spread = new DirectEventSync({
    ports: {
      pairs: () => h.state.specs,
      target: (id) => TARGETS.get(id),
      isBusy: () => false,
      launch: (_t, pairId, reasons) => {
        h.launches.push({ pairId, reasons });
      },
      activity: () => undefined,
    },
    clock: h.clock,
    watch: h.w.watch,
    spawn: h.s.spawn,
    sshBinary: 'ssh',
    platform: 'linux',
    random: () => (n++ === 0 ? 0 : 0.8),
  });
  h.launches.length = 0;
  spread.start();
  h.clock.advance(5_000);
  assert.deepEqual(h.launches.map((l) => l.pairId), ['pair-1']);
  h.clock.advance(8_000);
  assert.deepEqual(h.launches.map((l) => l.pairId), ['pair-1', 'pair-2']);
  spread.stop();
});

void test('orchestrator: a hint target without a pinned host key is refused, not trusted', () => {
  const unpinned: DirectTarget = { ...HOST_TARGET, id: 'cccccccc-0000-4000-8000-000000000003' };
  delete (unpinned as Partial<DirectTarget>).knownHostsFile;
  TARGETS.set(unpinned.id, unpinned);
  try {
    const h = harness([{ ...PAIR, events: { hints: { targetId: unpinned.id, topic: 'x' } } }]);
    h.sync.start();
    assert.equal(h.s.children.length, 0);
    assert.ok(h.activity.some((a) => a.includes('known_hosts')));
    assert.equal(h.sync.hasEdges('pair-1'), false, 'an unbuildable hint session is no edge — keeps the normal interval');
    h.sync.stop();
  } finally {
    TARGETS.delete(unpinned.id);
  }
});

// ── persistence ──────────────────────────────────────────────────────────────────────────────

function deviceDoc(events: unknown): Record<string, unknown> {
  return {
    schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION,
    deviceId: 'd1',
    deviceName: 'host',
    directTargets: [HOST_TARGET, NAS_TARGET],
    folders: [
      {
        id: 'f1',
        displayName: 'library',
        localPath: process.platform === 'win32' ? 'C:\\library' : '/library',
        excludes: [],
        enabled: true,
        destinations: [
          {
            kind: 'direct',
            id: 'pair-1',
            targetId: NAS_TARGET.id,
            remoteSubpath: 'library',
            mode: 'sync',
            enabled: true,
            excludes: [],
            ...(events !== undefined ? { events } : {}),
          },
        ],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  };
}

void test('persistence: an events block survives a load; absence stays absence', () => {
  const ev = { watchLocal: true, hints: { targetId: HOST_TARGET.id, topic: 'music-inbox' } };
  const { doc, report } = loadDeviceDocument(deviceDoc(ev), { now: '2026-12-21T00:00:00.000Z', hostname: 'h' });
  const dest = doc.folders[0]?.destinations[0];
  assert.ok(dest !== undefined && isDirect(dest));
  assert.deepEqual(dest.events, ev);
  assert.equal(report.repairs.length, 0);

  const plain = loadDeviceDocument(deviceDoc(undefined), { now: '2026-12-21T00:00:00.000Z', hostname: 'h' });
  const d2 = plain.doc.folders[0]?.destinations[0];
  assert.ok(d2 !== undefined && isDirect(d2));
  assert.equal('events' in d2, false);
});

void test('persistence: an invalid events block is dropped with a repair, the pair survives', () => {
  const { doc, report } = loadDeviceDocument(
    deviceDoc({ hints: { targetId: 'gone', topic: 'x' } }),
    { now: '2026-12-21T00:00:00.000Z', hostname: 'h' },
  );
  const dest = doc.folders[0]?.destinations[0];
  assert.ok(dest !== undefined && isDirect(dest));
  assert.equal(dest.events, undefined);
  assert.ok(report.repairs.some((r) => r.includes('"events"')));
});

void test('manager: events are set, validated, persisted and cleared through updateFolder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lowscramble-events-cfg-'));
  const data = mkdtempSync(join(tmpdir(), 'lowscramble-events-data-'));
  const settings = await SettingsStore.open({ root, logger: () => undefined });
  const manager = new DirectTargetManager({ settings, configDir: root });
  const nas = await manager.createTarget({
    displayName: 'nas',
    host: 'nas.example',
    sshUser: 'sync',
    sshKeyPath: join(root, 'k'),
    knownHostsFile: join(root, 'kh'),
  });
  const bare = await manager.createTarget({
    displayName: 'bare',
    host: 'bare.example',
    sshUser: 'sync',
    sshKeyPath: join(root, 'k'),
  });
  const pair = await manager.addFolder({ targetId: nas.id, localPath: data });
  assert.equal(pair.events, undefined);

  const ev = { watchLocal: true, hints: { targetId: nas.id, topic: 'inbox' }, safetyIntervalSec: 7200 };
  const updated = await manager.updateFolder(nas.id, pair.id, { events: ev });
  assert.deepEqual(updated.events, ev);

  await assert.rejects(manager.updateFolder(nas.id, pair.id, { events: { watchLocal: 1 } }), VaultValidationError);
  await assert.rejects(
    manager.updateFolder(nas.id, pair.id, { events: { afterChange: { targetId: bare.id, command: 'x' } } }),
    /known_hosts/,
  );
  // Unrelated patches leave the block alone.
  const again = await manager.updateFolder(nas.id, pair.id, { excludes: ['*.tmp'] });
  assert.deepEqual(again.events, ev);

  // Persisted: a fresh store sees it.
  const reopened = new DirectTargetManager({ settings: await SettingsStore.open({ root, logger: () => undefined }), configDir: root });
  assert.deepEqual(reopened.getFolder(nas.id, pair.id)?.events, ev);

  const cleared = await manager.updateFolder(nas.id, pair.id, { events: null });
  assert.equal(cleared.events, undefined);
});

void test('manager: removing a target strips other pairs\u2019 references to it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lowscramble-events-cfg-'));
  const data = mkdtempSync(join(tmpdir(), 'lowscramble-events-data-'));
  const settings = await SettingsStore.open({ root, logger: () => undefined });
  const manager = new DirectTargetManager({ settings, configDir: root });
  const nas = await manager.createTarget({
    displayName: 'nas',
    host: 'nas.example',
    sshUser: 'sync',
    sshKeyPath: join(root, 'k'),
    knownHostsFile: join(root, 'kh'),
  });
  const producer = await manager.createTarget({
    displayName: 'producer',
    host: 'producer.example',
    sshUser: 'sync',
    sshKeyPath: join(root, 'k'),
    knownHostsFile: join(root, 'kh2'),
  });
  const pair = await manager.addFolder({ targetId: nas.id, localPath: data });
  await manager.updateFolder(nas.id, pair.id, {
    events: { watchLocal: true, hints: { targetId: producer.id, topic: 'inbox' } },
  });
  await manager.removeTarget(producer.id);
  assert.deepEqual(manager.getFolder(nas.id, pair.id)?.events, { watchLocal: true });
});


// ── review round 2 ───────────────────────────────────────────────────────────────────────────

void test('glob matcher: the ReDoS pattern runs in linear time (< 50 ms)', () => {
  const evil = 'a**a**a**a**a**a**a**a**a**a**b';
  const ignore = makeWatchIgnore([evil, `/${evil}`, '*'.repeat(1_000) + 'b', `{${'x,'.repeat(40)}y}`]);
  const path = 'a'.repeat(40);
  const started = performance.now();
  for (let i = 0; i < 10; i++) ignore(path);
  const ms = (performance.now() - started) / 10;
  assert.ok(ms < 50, `took ${ms.toFixed(1)} ms per event`);
  assert.equal(ignore(path), false);
  // Still a matcher: the evil pattern matches where it should.
  assert.equal(compileRcloneGlob(evil)?.('a/a/aaaaaaaaab'), true);
});

void test('glob matcher: rclone semantics kept (anchoring, *, **, ?, classes, braces)', () => {
  const m = (p: string, path: string): boolean | undefined => compileRcloneGlob(p)?.(path);
  assert.equal(m('*.tmp', 'a/b/c.tmp'), true);
  assert.equal(m('*.tmp', 'a/b.tmp/c'), false);
  assert.equal(m('/top/*.tmp', 'top/x.tmp'), true);
  assert.equal(m('/top/*.tmp', 'deep/top/x.tmp'), false);
  assert.equal(m('cache/**', 'x/cache/a/b'), true);
  assert.equal(m('/c*e/x', 'cache/x'), true);
  assert.equal(m('/c*e/x', 'ca/che/x'), false, '* never crosses /');
  assert.equal(m('/c**e/x', 'ca/che/x'), true);
  assert.equal(m('c*e/x', 'ca/che/x'), true, 'unanchored: may start at a later segment');
  assert.equal(m('file?.bin', 'file1.bin'), true);
  assert.equal(m('file[0-9].bin', 'file7.bin'), true);
  assert.equal(m('file[!0-9].bin', 'file7.bin'), false);
  assert.equal(m('*.{jpg,png}', 'a/b.png'), true);
  assert.equal(m('*.{jpg,png}', 'a/b.gif'), false);
  // Over-long / wildcard-heavy patterns are skipped, not slow.
  assert.equal(compileRcloneGlob('*?'.repeat(40)), undefined);
  assert.equal(compileRcloneGlob('a'.repeat(600)), undefined);
});

void test('min launch gap: back-to-back hints never start runs closer than 30 s, follow-up included', () => {
  const clock = new FakeClock();
  const busy = { value: false };
  const startedAt: number[] = [];
  const trigger = new PairTrigger({
    clock,
    minLaunchGapMs: 30_000,
    isBusy: () => busy.value,
    launch: () => {
      startedAt.push(clock.now());
      busy.value = true;
    },
  });
  // A producer publishing a hint every 2 s for 5 minutes; every run ends 1 s after it starts,
  // and every run sees new hints (dirty) — the worst case for back-to-back follow-ups.
  for (let t = 0; t < 300_000; t += 1_000) {
    if (t % 2_000 === 0) trigger.trigger('hint');
    clock.advance(1_000);
    if (busy.value) {
      trigger.trigger('hint');
      clock.advance(0);
      busy.value = false;
      trigger.jobFinished({ ok: true });
    }
  }
  assert.ok(startedAt.length >= 5, `only ${String(startedAt.length)} runs`);
  for (let i = 1; i < startedAt.length; i++) {
    const gap = (startedAt[i] ?? 0) - (startedAt[i - 1] ?? 0);
    assert.ok(gap >= 30_000, `runs ${String(i - 1)}→${String(i)} only ${String(gap)} ms apart`);
  }
});

void test('cancel: a cancelled job does not start the queued follow-up', () => {
  const clock = new FakeClock();
  const { trigger, launches, busy } = makeTrigger(clock);
  trigger.trigger('hint');
  clock.advance(5_000);
  trigger.trigger('local-change');
  clock.advance(5_000);
  assert.equal(trigger.dirty, true);
  busy.value = false;
  trigger.jobFinished({ ok: false, cancelled: true });
  clock.advance(600_000);
  assert.equal(launches.length, 1);
  assert.equal(trigger.dirty, false);
});

void test('after-change: stop() kills an in-flight hook child', async () => {
  const clock = new FakeClock();
  const s = fakeSpawn();
  const results: unknown[] = [];
  const throttle = new AfterChangeThrottle({
    clock,
    run: async (signal) => {
      results.push(await runSshCommand(s.spawn, 'ssh', ['x'], 30_000, clock, signal));
    },
  });
  throttle.request();
  assert.equal(s.children.length, 1);
  throttle.stop();
  await flushMicrotasks();
  assert.deepEqual(s.children[0]?.killed, ['SIGKILL']);
  assert.equal(results.length, 1);
  assert.equal(clock.pendingTimers, 0);
});

void test('hint session: stop() resolves only once the child is gone', async () => {
  const clock = new FakeClock();
  const { session, children } = makeSession(clock);
  session.start();
  let stopped = false;
  void session.stop().then(() => {
    stopped = true;
  });
  await flushMicrotasks();
  assert.equal(stopped, false);
  children[0]?.exit(null, 'SIGTERM');
  await flushMicrotasks();
  assert.equal(stopped, true);
  // A child that ignores SIGTERM is SIGKILLed after the grace period, then it resolves.
  const second = makeSession(clock);
  second.session.start();
  let done = false;
  void second.session.stop().then(() => {
    done = true;
  });
  clock.advance(5_000);
  await flushMicrotasks();
  assert.deepEqual(second.children[0]?.killed, ['SIGTERM', 'SIGKILL']);
  assert.equal(done, true);
});

void test('orchestrator: a config change waits for the old hint child before spawning the new one', async () => {
  const h = harness([PAIR]);
  h.sync.start();
  assert.equal(h.s.children.length, 1);
  h.state.specs = [{ ...PAIR, events: { ...PAIR.events, hints: { targetId: HOST_TARGET.id, topic: 'other-topic' } } }];
  h.sync.refresh();
  await flushMicrotasks();
  assert.equal(h.s.children.length, 1, 'old child still exiting — no second one yet');
  h.s.children[0]?.exit(null, 'SIGTERM');
  await flushMicrotasks();
  assert.equal(h.s.children.length, 2);
  assert.equal(h.s.children[1]?.args[h.s.children[1].args.length - 1], 'other-topic');
  h.sync.stop();
});

void test('orchestrator: hints configured but dead keep the normal interval; flips are reported', () => {
  // watchLocal + hints on a target WITHOUT a pinned key: the watcher arms, hints never do.
  const unpinned: DirectTarget = { ...HOST_TARGET, id: 'dddddddd-0000-4000-8000-000000000004' };
  delete (unpinned as Partial<DirectTarget>).knownHostsFile;
  TARGETS.set(unpinned.id, unpinned);
  try {
    const h = harness([{ ...PAIR, events: { watchLocal: true, hints: { targetId: unpinned.id, topic: 'x' } } }]);
    h.sync.start();
    assert.equal(h.w.handles.length, 1);
    assert.equal(h.sync.hasEdges('pair-1'), false, 'dead hints → not event-driven');
    assert.deepEqual(h.flips, []);
    h.sync.stop();
  } finally {
    TARGETS.delete(unpinned.id);
  }

  // Live hints that go quiet: after the 5-min grace the pair flips back to the normal interval.
  const h = harness([PAIR]);
  h.sync.start();
  h.s.children[0]?.line('hint 1');
  assert.deepEqual(h.flips, ['pair-1:true']);
  h.s.children[0]?.exit(255); // host gone; reconnects keep failing
  for (let i = 0; i < 40; i++) {
    h.clock.advance(10_000);
    const last = h.s.children[h.s.children.length - 1];
    if (last !== undefined && !last.exited) last.exit(255);
  }
  assert.deepEqual(h.flips, ['pair-1:true', 'pair-1:false']);
  // Watcher failure is a flip too (after hints come back).
  for (let i = 0; i < 20; i++) {
    const last = h.s.children[h.s.children.length - 1];
    if (last !== undefined && !last.exited) break;
    h.clock.advance(60_000);
  }
  h.s.children[h.s.children.length - 1]?.line('hint 2');
  assert.equal(h.flips[h.flips.length - 1], 'pair-1:true');
  h.w.handles[0]?.fail();
  assert.equal(h.flips[h.flips.length - 1], 'pair-1:false');
  h.sync.stop();
});

void test('orchestrator: no ssh client at a fixed location → hints and hook off, watcher still works', () => {
  const h = harness([PAIR]);
  h.sync.stop();
  const activity: string[] = [];
  const sync = new DirectEventSync({
    ports: {
      pairs: () => [PAIR],
      target: (id) => TARGETS.get(id),
      isBusy: () => false,
      launch: () => undefined,
      activity: (_l, _t, _p, m) => activity.push(m),
    },
    clock: h.clock,
    watch: h.w.watch,
    spawn: h.s.spawn,
    sshBinary: null,
    platform: 'linux',
  });
  sync.start();
  sync.jobFinished('pair-1', { ok: true, changed: true });
  assert.equal(h.s.children.length, 0);
  assert.equal(activity.filter((m) => m.includes('no OpenSSH client')).length, 2);
  assert.equal(sync.state('pair-1')?.watching, true);
  sync.stop();
});

void test('redaction: commands never leave the daemon, only whether one is set', () => {
  const info = redactDirectPairEvents({
    watchLocal: true,
    hints: { targetId: 't', topic: 'x', command: '/opt/secret-cmd' },
    afterChange: { targetId: 't', command: 'rm -rf ~' },
    safetyIntervalSec: 3600,
  });
  assert.deepEqual(info, {
    watchLocal: true,
    hints: { targetId: 't', topic: 'x', customCommand: true },
    afterChange: { targetId: 't', hasCommand: true },
    safetyIntervalSec: 3600,
  });
  assert.ok(!JSON.stringify(info).includes('secret-cmd'));
  assert.equal(eventsCarryCommand({ hints: { targetId: 't', topic: 'x' } }), false);
  assert.equal(eventsCarryCommand({ hints: { targetId: 't', topic: 'x', command: 'c' } }), true);
  assert.equal(eventsCarryCommand({ afterChange: { targetId: 't', command: 'c' } }), true);
  assert.equal(eventsCarryCommand(null), false);
});


void test('glob matcher: 256 worst-case patterns cost a bounded amount per event (< 50 ms)', () => {
  // Two adversarial shapes at the per-pattern caps (32 `**`): one far past the total state budget,
  // one that keeps EVERY state live on a run of a's (the real cost driver).
  // (The all-live set fits the state budget; the per-event step cap is what bounds it.)
  const cases: [string[], string, boolean][] = [
    [Array.from({ length: 256 }, (_v, i) => `${'**aaaaaaaaaaaaa'.repeat(31)}**${String(i)}`), 'a/'.repeat(125), true],
    [Array.from({ length: 256 }, (_v, i) => `${'**a'.repeat(31)}**b${String(i)}`), 'a'.repeat(250), false],
    [Array.from({ length: 256 }, (_v, i) => `${'**a'.repeat(31)}**b${String(i)}`), 'a'.repeat(4_000), false],
  ];
  for (const [patterns, path, overBudget] of cases) {
    let skipped = 0;
    let reports = 0;
    const ignore = makeWatchIgnore(patterns, (n) => {
      skipped += n;
      reports++;
    });
    if (overBudget) {
      assert.ok(skipped > 0 && reports === 1, 'patterns past the total budget are left out — reported once');
    }
    ignore(path); // warm-up
    const runs = 5;
    const started = performance.now();
    for (let i = 0; i < runs; i++) ignore(path);
    const ms = (performance.now() - started) / runs;
    assert.ok(ms < 50, `took ${ms.toFixed(1)} ms per event`);
    // Too costly to decide is never "noise": the event still counts as a change.
    assert.equal(ignore(path), false);
  }
  // Ordinary patterns are unaffected by the caps.
  assert.equal(makeWatchIgnore(['*.tmp'])('x/'.repeat(500) + 'y.tmp'), true);
});
