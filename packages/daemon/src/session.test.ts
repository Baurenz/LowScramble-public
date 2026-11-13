import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  ACCOUNT_FIGURE_MAX_AGE_MS,
  ScrambleSession,
  accountFigureIsFresh,
  crashSummary,
  looksLikeNodeCrash,
  type SessionSpawn,
} from './session.js';

/**
 * A fake `scramble-cli` child: enough of a ChildProcess for `#run` to spawn it, read nothing, and
 * see it close cleanly. Every spawn's `env` is captured so a test can assert what the child got.
 */
function fakeSpawn(captured: NodeJS.ProcessEnv[]): SessionSpawn {
  return (_binary, _args, env) => {
    captured.push(env);
    const child = new EventEmitter() as unknown as ChildProcess;
    const mkStream = (): EventEmitter & { setEncoding(): void } => {
      const s = new EventEmitter() as EventEmitter & { setEncoding(): void };
      s.setEncoding = (): void => {};
      return s;
    };
    (child as unknown as { stdout: unknown }).stdout = mkStream();
    (child as unknown as { stderr: unknown }).stderr = mkStream();
    (child as unknown as { stdin: unknown }).stdin = { end: (): void => {} };
    // Close on the next tick so listeners are attached first.
    setImmediate(() => child.emit('close', 0));
    return child;
  };
}

void test('session: without stateHome, the child inherits the given env unchanged (no HOME override)', async () => {
  const captured: NodeJS.ProcessEnv[] = [];
  const session = new ScrambleSession({
    env: { HOME: '/home/real', USERPROFILE: 'C:\\Users\\real', PATH: '/bin' },
    spawnImpl: fakeSpawn(captured),
  });
  await session.status(true);

  assert.equal(captured.length, 1);
  const env = captured[0]!;
  assert.equal(env['HOME'], '/home/real');
  assert.equal(env['USERPROFILE'], 'C:\\Users\\real');
});

void test('session: stateHome overrides BOTH HOME and USERPROFILE, dropping the inherited ones', async () => {
  const captured: NodeJS.ProcessEnv[] = [];
  const session = new ScrambleSession({
    env: { HOME: '/home/real', USERPROFILE: 'C:\\Users\\real', PATH: '/bin' },
    stateHome: '/config/scramblesync/scramble-home',
    spawnImpl: fakeSpawn(captured),
  });
  await session.status(true);

  const env = captured[0]!;
  // Both point at the isolated home — os.homedir() follows USERPROFILE on Windows, HOME on POSIX,
  // so setting only one would still let scramble-cli touch the real profile.
  assert.equal(env['HOME'], '/config/scramblesync/scramble-home');
  assert.equal(env['USERPROFILE'], '/config/scramblesync/scramble-home');
  // The unrelated var still passes through.
  assert.equal(env['PATH'], '/bin');
});

void test('session: SCRAMBLE_WEBDAV_PASSWORD is always stripped from the child env', async () => {
  const captured: NodeJS.ProcessEnv[] = [];
  const session = new ScrambleSession({
    env: { SCRAMBLE_WEBDAV_PASSWORD: 'super-secret', PATH: '/bin' },
    spawnImpl: fakeSpawn(captured),
  });
  await session.status(true);

  assert.equal(captured[0]!['SCRAMBLE_WEBDAV_PASSWORD'], undefined);
});

/**
 * A fake `scramble-cli login` that asks for a 2FA code, then — instead of exiting — re-prints the
 * SAME prompt if the code it's handed doesn't equal `rightCode`. This is the real, observed shape
 * of a rejected verification code (verified against the account's actual behaviour on 2026-07-23):
 * the process never emits `close`, so a fix that only waits on `close` would hang to a timeout
 * instead of surfacing "wrong code."
 */
function fakeSpawnWithReprompt(rightCode: string): SessionSpawn {
  return (_binary, _args, _env) => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdout = new EventEmitter() as EventEmitter & { setEncoding(): void };
    stdout.setEncoding = (): void => {};
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stderr: unknown }).stderr = Object.assign(new EventEmitter(), { setEncoding: (): void => {} });
    let sawPassword = false;
    (child as unknown as { stdin: unknown }).stdin = {
      write: (line: string): void => {
        const value = line.trim();
        if (!sawPassword) {
          sawPassword = true;
          setImmediate(() => stdout.emit('data', '2FA Code: '));
          return;
        }
        if (value === rightCode) {
          setImmediate(() => child.emit('close', 0));
        } else {
          setImmediate(() => stdout.emit('data', '2FA Code: '));
        }
      },
      end: (): void => {},
    };
    return child;
  };
}

void test('session: a rejected verification code makes the CLI reprompt (no close) — verify() still rejects, not hangs', async () => {
  const session = new ScrambleSession({ spawnImpl: fakeSpawnWithReprompt('999999'), commandTimeoutMs: 2_000 });

  const started = await session.login('someone@example.org', 'hunter2');
  assert.equal(started.needsVerification, true);

  await assert.rejects(
    () => session.verify('000000'),
    (err: unknown) => err instanceof Error && /rejected that verification code/i.test(err.message),
  );
});

void test('session: a correct verification code resolves cleanly after a login', async () => {
  const session = new ScrambleSession({ spawnImpl: fakeSpawnWithReprompt('999999'), commandTimeoutMs: 2_000 });

  const started = await session.login('someone@example.org', 'hunter2');
  assert.equal(started.needsVerification, true);

  await session.verify('999999');
});

/**
 * A fake `scramble-cli login` that accepts the code, prints "Login successful" and then NEVER exits
 * (the real CLI did exactly that, or was too slow, on 2026-10-02): `verify` must resolve on the
 * message instead of waiting for a `close` that does not come.
 */
function fakeSpawnThatHangsAfterSuccess(): { spawn: SessionSpawn; killed: () => boolean } {
  let wasKilled = false;
  const spawn: SessionSpawn = () => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdout = new EventEmitter() as EventEmitter & { setEncoding(): void };
    stdout.setEncoding = (): void => {};
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stderr: unknown }).stderr = Object.assign(new EventEmitter(), { setEncoding: (): void => {} });
    (child as unknown as { kill: () => boolean }).kill = (): boolean => {
      wasKilled = true;
      return true;
    };
    let sawPassword = false;
    (child as unknown as { stdin: unknown }).stdin = {
      write: (): void => {
        if (!sawPassword) {
          sawPassword = true;
          setImmediate(() => stdout.emit('data', '2FA Code: '));
          return;
        }
        setImmediate(() => stdout.emit('data', 'Login successful\n'));
      },
      end: (): void => {},
    };
    return child;
  };
  return { spawn, killed: () => wasKilled };
}

void test('session: "Login successful" settles verify() even though the CLI never exits', async () => {
  const fake = fakeSpawnThatHangsAfterSuccess();
  const session = new ScrambleSession({ spawnImpl: fake.spawn, commandTimeoutMs: 200, verifyTimeoutMs: 5_000 });
  const started = await session.login('someone@example.org', 'hunter2');
  assert.equal(started.needsVerification, true);

  const t0 = Date.now();
  await session.verify('123456');
  assert.ok(Date.now() - t0 < 1_000, 'resolved on the message, not on a timeout');
  // The grace period before the child is stopped is seconds, not zero: the session is written first.
  assert.equal(fake.killed(), false);
});

void test('session: verify() waits longer than the 30 s command timeout for a CLI that is merely slow', async () => {
  // commandTimeoutMs is tiny, verifyTimeoutMs is not: a slow-but-working CLI must not be killed by
  // the former. The fake closes cleanly after 400 ms, i.e. after the command timeout would have fired.
  const spawn: SessionSpawn = () => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdout = new EventEmitter() as EventEmitter & { setEncoding(): void };
    stdout.setEncoding = (): void => {};
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stderr: unknown }).stderr = Object.assign(new EventEmitter(), { setEncoding: (): void => {} });
    let sawPassword = false;
    (child as unknown as { stdin: unknown }).stdin = {
      write: (): void => {
        if (!sawPassword) {
          sawPassword = true;
          setImmediate(() => stdout.emit('data', '2FA Code: '));
          return;
        }
        setTimeout(() => child.emit('close', 0), 400);
      },
      end: (): void => {},
    };
    return child;
  };
  const session = new ScrambleSession({ spawnImpl: spawn, commandTimeoutMs: 100, verifyTimeoutMs: 5_000 });
  await session.login('someone@example.org', 'hunter2');
  await session.verify('123456');
});

// ── the account/quota snapshot and its age ───────────────────────────────────

const STATUS_OUT = 'Logged in:\n  User: sam\n  Email: someone@example.org\n';
const INFO_OUT = [
  'Drive Usage:',
  '  Used: 25.80 GB',
  '  Available: 19.97 TB',
  '',
  'Daily Upload Quota:',
  '  Remaining: 70 GB of 70 GB',
  '  Uploaded:  0 B',
  '  Reset in:  12:28',
  '',
].join('\n');

/**
 * A fake `scramble-cli` that answers per subcommand, and can be told to make `info` fail the way it
 * really did — `Error: fetch failed`, i.e. the child never produces usable output.
 */
function fakeCli(answer: (op: string) => string | 'fail'): SessionSpawn {
  return (_binary, args, _env) => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const mkStream = (): EventEmitter & { setEncoding(): void } =>
      Object.assign(new EventEmitter(), { setEncoding: (): void => {} });
    const stdout = mkStream();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stderr: unknown }).stderr = mkStream();
    (child as unknown as { stdin: unknown }).stdin = { end: (): void => {} };
    const out = answer(args[args.length - 1] ?? '');
    setImmediate(() => {
      if (out === 'fail') {
        child.emit('error', new Error('fetch failed'));
        return;
      }
      stdout.emit('data', out);
      child.emit('close', 0);
    });
    return child;
  };
}

void test('session: a failed `info` keeps the numbers but NEVER re-stamps their age', async () => {
  // Regression: the catch stored `{ value: previous, at: now }`, so a figure of any age went on
  // being served as the account's own. `scramble-cli info` returned `fetch failed` twice in one
  // night, and this figure is what the machine-backup brake paces a 68 GB/day upload against — an
  // hours-old number wearing a fresh timestamp is not a stale reading, it is a wrong one.
  let clock = 1_000_000;
  let infoWorks = true;
  const session = new ScrambleSession({
    spawnImpl: fakeCli((op) => {
      if (op === 'status') return STATUS_OUT;
      if (op === 'info') return infoWorks ? INFO_OUT : 'fail';
      return '';
    }),
    now: () => clock,
  });

  const first = await session.refreshAccount();
  assert.equal(first?.observedAt, clock);
  assert.equal(first?.upload?.capBytes, 70_000_000_000);
  const readAt = clock;

  // Six minutes later `info` is broken. The numbers survive — a stale storage bar still beats an
  // empty one — but the stamp must stay where the reading was taken.
  clock += 6 * 60_000;
  infoWorks = false;
  const second = await session.refreshAccount();
  assert.equal(second?.upload?.capBytes, 70_000_000_000, 'the last good numbers were thrown away');
  assert.equal(second?.observedAt, readAt, 'a failed refresh re-stamped the figure as fresh');
  // Still young enough to be quoted as the account's own.
  assert.equal(accountFigureIsFresh(second, clock), true);

  // Past the max age it is visibly stale, which is what makes a caller treat it as a lower bound
  // (`device-estimate`) and refuse to start a machine backup against it.
  clock = readAt + ACCOUNT_FIGURE_MAX_AGE_MS + 1;
  await session.refreshAccount();
  const stale = session.account();
  assert.equal(stale?.observedAt, readAt);
  assert.equal(accountFigureIsFresh(stale, clock), false);

  // And a figure that comes back is fresh again, with a stamp that finally moved.
  infoWorks = true;
  const healed = await session.refreshAccount();
  assert.equal(healed?.observedAt, clock);
  assert.equal(accountFigureIsFresh(healed, clock), true);
});

/** Like {@link fakeCli}, but a command can also END the way a stalled request does: output, exit 1. */
function fakeCliExiting(answer: (op: string) => { out: string; code: number } | 'fail'): SessionSpawn {
  return (_binary, args, _env) => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const mkStream = (): EventEmitter & { setEncoding(): void } =>
      Object.assign(new EventEmitter(), { setEncoding: (): void => {} });
    const stdout = mkStream();
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stderr: unknown }).stderr = mkStream();
    (child as unknown as { stdin: unknown }).stdin = { end: (): void => {} };
    const result = answer(args[args.length - 1] ?? '');
    setImmediate(() => {
      if (result === 'fail') {
        child.emit('error', new Error('spawn failed'));
        return;
      }
      stdout.emit('data', result.out);
      child.emit('close', result.code);
    });
    return child;
  };
}

void test('session: an `info` that exits non-zero is a failed refresh, and says what the CLI said', async () => {
  // Measured live 2026-11-13: while a backup walks, `scramble-cli info` now and then ends after its
  // own 120 s with `Error: TIMEOUT_ERROR` and exit 1 — and answers in a second a minute later. The
  // exit code used to be ignored, so the empty output was parsed, stamped NOW and stored: the last
  // good figure was gone and a reading with no quota in it looked fresh.
  let clock = 1_000_000;
  let stalled = false;
  const session = new ScrambleSession({
    spawnImpl: fakeCliExiting((op) => {
      if (op === 'status') return { out: STATUS_OUT, code: 0 };
      if (op === 'info') return stalled ? { out: 'Error: TIMEOUT_ERROR\n', code: 1 } : { out: INFO_OUT, code: 0 };
      return { out: '', code: 0 };
    }),
    now: () => clock,
  });

  const first = await session.refreshAccount();
  const readAt = clock;
  assert.equal(first?.upload?.capBytes, 70_000_000_000);
  assert.equal(session.lastAccountError(), undefined);

  clock += 60_000;
  stalled = true;
  const second = await session.refreshAccount();
  assert.equal(second?.upload?.capBytes, 70_000_000_000, 'the last good figure was thrown away');
  assert.equal(second?.observedAt, readAt, 'a failed `info` re-stamped the figure');
  assert.match(session.lastAccountError() ?? '', /exited 1/);
  assert.match(session.lastAccountError() ?? '', /TIMEOUT_ERROR/);

  // The next answer clears it: this is the last failure's reason, not a history.
  clock += 60_000;
  stalled = false;
  const healed = await session.refreshAccount();
  assert.equal(healed?.observedAt, clock);
  assert.equal(session.lastAccountError(), undefined);
});

void test('session: a status that could not be read does not throw the account figure away', async () => {
  // An unreadable status is not a logout. Treated as one, it replaced the snapshot with nothing and
  // set the next look a whole TTL (5 min) away — longer than a machine backup may run blind, from
  // one subprocess that failed to start.
  let clock = 1_000_000;
  let statusWorks = true;
  const session = new ScrambleSession({
    spawnImpl: fakeCliExiting((op) => {
      if (op === 'status') return statusWorks ? { out: STATUS_OUT, code: 0 } : 'fail';
      return { out: INFO_OUT, code: 0 };
    }),
    now: () => clock,
  });

  const first = await session.refreshAccount();
  const readAt = clock;
  assert.equal(first?.upload?.capBytes, 70_000_000_000);

  clock += 60_000; // past the status cache
  statusWorks = false;
  const second = await session.refreshAccount();
  assert.equal(second?.upload?.capBytes, 70_000_000_000, 'an unreadable status wiped the figure');
  assert.equal(second?.observedAt, readAt);
  assert.match(session.lastAccountError() ?? '', /status could not be read/);

  clock += 60_000;
  statusWorks = true;
  const healed = await session.refreshAccount();
  assert.equal(healed?.observedAt, clock);
});

void test('session: a figure stamped in the future is refused, not treated as infinitely fresh', () => {
  // A clock that jumped backwards must not be able to make an old figure look brand new — the
  // decision behind it is worth a non-retryable 403.
  assert.equal(accountFigureIsFresh({ observedAt: 5_000 }, 4_000), false);
  assert.equal(accountFigureIsFresh(undefined, 4_000), false);
});

const CWD_CRASH = [
  'node:internal/bootstrap/switches/does_own_process_state:142',
  '    cachedCwd = rawMethods.cwd();',
  '                           ^',
  '',
  'Error: EPERM: process.cwd failed with error operation not permitted, uv_cwd',
  '    at wrappedCwd (node:internal/bootstrap/switches/does_own_process_state:142:28)',
  '    at process.cwd (node:internal/bootstrap/switches/does_own_process_state:149:30)',
  '',
  'Node.js v22.1.0',
].join('\n');

void test('session: a Node crash is recognised, a plain CLI rejection is not', () => {
  assert.equal(looksLikeNodeCrash(CWD_CRASH), true);
  assert.equal(looksLikeNodeCrash('Login failed: invalid email or password'), false);
  assert.equal(looksLikeNodeCrash('Password:\nLogin failed'), false);
});

void test('session: a crash summary is the Error line, not the stack header', () => {
  assert.match(crashSummary(CWD_CRASH), /^Error: EPERM: process\.cwd failed/);
});

void test('session: a login whose CLI crashed is "internal", never "unauthorized"', async () => {
  const spawn: SessionSpawn = () => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdout = Object.assign(new EventEmitter(), { setEncoding: (): void => {} });
    const stderr = Object.assign(new EventEmitter(), { setEncoding: (): void => {} });
    (child as unknown as { stdout: unknown }).stdout = stdout;
    (child as unknown as { stderr: unknown }).stderr = stderr;
    (child as unknown as { stdin: unknown }).stdin = {
      write: (): void => {
        setImmediate(() => {
          stderr.emit('data', CWD_CRASH);
          child.emit('close', 1);
        });
      },
      end: (): void => {},
    };
    return child;
  };
  const session = new ScrambleSession({ spawnImpl: spawn, commandTimeoutMs: 2_000 });
  await assert.rejects(
    () => session.login('someone@example.org', 'hunter2'),
    (err: unknown) =>
      (err as { code?: string }).code === 'internal' && /CLI crashed while signing in/.test((err as Error).message),
  );
});
