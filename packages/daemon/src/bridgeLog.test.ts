/** The bridge's stderr reaches the daemon log at `warn`, bounded per window; stdout stays `debug`. */

import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeLogForwarder } from './bridgeLog.js';
import type { LogFields, LoggerLike } from './logging.js';

function fakeLog(): { log: LoggerLike; lines: { level: string; message: string; fields?: LogFields | undefined }[] } {
  const lines: { level: string; message: string; fields?: LogFields | undefined }[] = [];
  const at = (level: string) => (message: string, fields?: LogFields) => void lines.push({ level, message, fields });
  return {
    lines,
    log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), addSecret: () => {} },
  };
}

void test('stderr lines are kept at warn, stdout stays at debug, blank stderr is skipped', () => {
  const { log, lines } = fakeLog();
  const f = new BridgeLogForwarder(log, { now: () => 0 });
  f.forward({ stream: 'stdout', line: 'Starting WebDAV server on http://127.0.0.1:1900' });
  f.forward({ stream: 'stderr', line: '  PUT /snapshots/abc failed: SessionKeyNotValid  ' });
  f.forward({ stream: 'stderr', line: '   ' });
  assert.deepEqual(
    lines.map((l) => [l.level, l.message, l.fields?.['line']]),
    [
      ['debug', 'bridge', 'Starting WebDAV server on http://127.0.0.1:1900'],
      ['warn', 'bridge stderr', 'PUT /snapshots/abc failed: SessionKeyNotValid'],
    ],
  );
});

void test('stderr is capped per window and the dropped count is reported when the next window opens', () => {
  const { log, lines } = fakeLog();
  let now = 1_000;
  const f = new BridgeLogForwarder(log, { maxLinesPerWindow: 2, windowMs: 100, now: () => now, schedule: () => {} });
  for (let i = 0; i < 5; i += 1) f.forward({ stream: 'stderr', line: `err ${String(i)}` });
  assert.equal(lines.length, 2);
  now += 99;
  f.forward({ stream: 'stderr', line: 'still same window' });
  assert.equal(lines.length, 2);
  now += 1;
  f.forward({ stream: 'stderr', line: 'next window' });
  assert.deepEqual(
    lines.slice(2).map((l) => [l.message, l.fields?.['dropped'] ?? l.fields?.['line']]),
    [
      ['bridge stderr lines dropped (rate cap)', 4],
      ['bridge stderr', 'next window'],
    ],
  );
});

void test('the dropped count is written at window end even when the bridge goes quiet', () => {
  const { log, lines } = fakeLog();
  const timers: { fn: () => void; ms: number }[] = [];
  let now = 0;
  const f = new BridgeLogForwarder(log, {
    maxLinesPerWindow: 1,
    windowMs: 100,
    now: () => now,
    schedule: (fn, ms) => void timers.push({ fn, ms }),
  });
  f.forward({ stream: 'stderr', line: 'a' });
  now = 30;
  f.forward({ stream: 'stderr', line: 'b' });
  f.forward({ stream: 'stderr', line: 'c' });
  assert.equal(timers.length, 1, 'one timer per window, not one per dropped line');
  assert.equal(timers[0]?.ms, 70);
  timers[0]?.fn();
  assert.deepEqual(lines.at(-1)?.fields?.['dropped'], 2);
  now = 200;
  f.forward({ stream: 'stderr', line: 'd' });
  assert.equal(lines.filter((l) => l.message.includes('dropped')).length, 1, 'not reported twice');
});

void test('a Basic auth credential in a stderr line is masked', () => {
  const { log, lines } = fakeLog();
  const f = new BridgeLogForwarder(log, { now: () => 0 });
  f.forward({ stream: 'stderr', line: 'request failed, Authorization: Basic YWRtaW46c2VjcmV0cGFzcw==' });
  assert.equal(lines[0]?.fields?.['line'], 'request failed, Authorization: Basic [redacted]');
});
