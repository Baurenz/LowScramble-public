import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Logger, isLogLevel } from './logging.js';

function capture(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line.trimEnd()) };
}

void test('secret-shaped fields are redacted structurally', () => {
  const sink = capture();
  const log = new Logger({ console: sink.write, level: 'debug' });
  log.info('spawning rclone', {
    remote: 'v_abc',
    RCLONE_CONFIG_V_ABC_PASSWORD: 'obscured-value-here',
    nested: { password2: 'another', token: 'tok_123456' },
  });
  const line = sink.lines[0] ?? '';
  assert.ok(!line.includes('obscured-value-here'));
  assert.ok(!line.includes('another'));
  assert.ok(!line.includes('tok_123456'));
  assert.ok(line.includes('v_abc'), 'non-secret context should survive');
});

void test('a registered secret is scrubbed even out of free text', () => {
  const sink = capture();
  const log = new Logger({ console: sink.write, level: 'debug' });
  log.addSecret('s3cret-bridge-password');
  log.info('bridge refused: SCRAMBLE_WEBDAV_PASSWORD=s3cret-bridge-password rejected', {
    detail: 'auth failed for s3cret-bridge-password',
  });
  const line = sink.lines[0] ?? '';
  assert.ok(!line.includes('s3cret-bridge-password'), line);
  assert.ok(line.includes('[redacted]'));
});

void test('a registered secret spanning the truncation boundary is still scrubbed, not left as a prefix', () => {
  // Regression: redact caps a string at 512 chars, and the literal scrub used to run only on the
  // already-truncated line — so a secret straddling char 512 was cut in half and its prefix leaked
  // into the log file the README tells users to attach to bug reports.
  const sink = capture();
  const log = new Logger({ console: sink.write, level: 'debug' });
  const secret = 'S3cretBridgePasswordAbCdEf0123456789';
  log.addSecret(secret);
  // A long free-text child line (as daemon.ts forwards from the bridge/rclone) with the secret
  // straddling redact's 512-char cap.
  const line = `${'x'.repeat(490)}${secret}${'y'.repeat(200)}`;
  log.debug('bridge', { line });
  const emitted = sink.lines[0] ?? '';
  assert.ok(!emitted.includes(secret), 'the full secret leaked');
  assert.ok(!emitted.includes(secret.slice(0, 20)), 'a partial prefix of the secret leaked');
  assert.ok(emitted.includes('[redacted]'));
});

void test('a persistent write failure does not leak a file descriptor per log line', (t) => {
  // Regression: on a full disk openSync (append) succeeds while writeSync throws ENOSPC; the catch
  // used to null the fd WITHOUT closing it, so every line opened and abandoned one more descriptor
  // until EMFILE broke rclone spawn, socket accepts and atomic writes across the whole daemon.
  if (!existsSync('/dev/full') || !existsSync('/proc/self/fd')) {
    t.skip('needs Linux /dev/full + /proc/self/fd');
    return;
  }
  const fdCount = (): number => readdirSync('/proc/self/fd').length;
  const before = fdCount();
  // dir=/dev, fileName=full → the log file is /dev/full: opens fine, every write returns ENOSPC.
  const log = new Logger({ dir: '/dev', fileName: 'full', console: () => undefined, level: 'debug' });
  for (let i = 0; i < 300; i += 1) log.info(`line ${String(i)}`);
  const after = fdCount();
  log.close();
  assert.ok(after - before < 20, `descriptor leak: fd count grew by ${String(after - before)}`);
});

void test('a secret containing JSON-escapable characters is still scrubbed', () => {
  const sink = capture();
  const log = new Logger({ console: sink.write, level: 'debug' });
  const secret = 'pa"ss\\word-long-enough';
  log.addSecret(secret);
  log.error('failure', { detail: `token ${secret} rejected` });
  assert.ok(!(sink.lines[0] ?? '').includes('pa\\"ss'), sink.lines[0]);
});

void test('short "secrets" are ignored so a log cannot be turned into noise', () => {
  const sink = capture();
  const log = new Logger({ console: sink.write, level: 'debug' });
  log.addSecret('abc');
  log.info('abc is everywhere in abcdef');
  assert.ok((sink.lines[0] ?? '').includes('abc is everywhere'));
});

void test('the level filters what is emitted', () => {
  const sink = capture();
  const log = new Logger({ console: sink.write, level: 'warn' });
  log.debug('nope');
  log.info('nope');
  log.warn('yes');
  log.error('yes');
  assert.equal(sink.lines.length, 2);
});

void test('records are one JSON object per line with at/level/msg', () => {
  const sink = capture();
  const log = new Logger({ console: sink.write, now: () => new Date('2026-07-22T12:00:00.000Z') });
  log.info('hello', { op: 'status' });
  const parsed = JSON.parse(sink.lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(parsed['at'], '2026-07-22T12:00:00.000Z');
  assert.equal(parsed['level'], 'info');
  assert.equal(parsed['msg'], 'hello');
  assert.equal(parsed['op'], 'status');
});

void test('the file rotates and keeps at most maxFiles generations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lowscramble-log-'));
  try {
    const log = new Logger({
      dir,
      console: () => undefined,
      level: 'debug',
      maxFileBytes: 4_096,
      maxFiles: 2,
    });
    for (let i = 0; i < 400; i += 1) {
      log.info(`line ${String(i)}`, { filler: 'x'.repeat(200) });
    }
    log.close();

    const files = (await readdir(dir)).sort();
    assert.ok(files.includes('daemon.log'));
    assert.ok(files.includes('daemon.log.1'));
    assert.ok(!files.includes('daemon.log.3'), `kept too many generations: ${files.join(', ')}`);
    const active = await readFile(join(dir, 'daemon.log'), 'utf8');
    assert.ok(active.length <= 4_096 + 1_000, 'the active file grew past its cap');
    assert.ok(active.includes('line 399'), 'the newest line should be in the active file');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('a logging failure never propagates to the caller', () => {
  const log = new Logger({
    console: () => {
      throw new Error('stdout is gone');
    },
  });
  assert.doesNotThrow(() => log.info('still fine'));
});

void test('isLogLevel accepts only the four levels', () => {
  assert.equal(isLogLevel('debug'), true);
  assert.equal(isLogLevel('trace'), false);
  assert.equal(isLogLevel(undefined), false);
});
