import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { ScrambleSession, type SessionSpawn } from './session.js';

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
