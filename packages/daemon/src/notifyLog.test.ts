import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NOTIFY_MAX_ANSWER_BYTES, NotifyLog, buildNotifyEvent } from './notifyLog.js';

const ev = (subject: string, body = 'b') =>
  buildNotifyEvent({ now: 1_794_000_000_123, host: 'workstation', subject, body, severity: 'warn', state: 'fail', key: 'lowscramble|workstation|x' });

async function fresh(): Promise<{ log: NotifyLog; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'notifylog-'));
  const path = join(dir, 'notify-events.jsonl');
  return { log: new NotifyLog(path), path };
}

void test('event: the shape the hub expects, seconds not milliseconds, plain ASCII on the wire', async () => {
  const e = buildNotifyEvent({ now: 1_794_000_000_123, host: 'workstation', subject: 'a  b\n c — ü', body: 'x', severity: 'urgent', state: 'fail', key: 'k', mailed: true });
  assert.equal(e.ts, 1_794_000_000.123);
  assert.equal(e.subject, 'a b c — ü', 'whitespace collapsed');
  assert.equal(e.source, 'lowscramble');
  assert.equal(e.urgent_mailed, true);
  assert.equal(e.telegram_sent, false);
  assert.match(e.id, /^[0-9a-f]{32}$/);
  const { log, path } = await fresh();
  await log.append(e);
  const raw = await readFile(path, 'utf8');
  assert.match(raw, /^[\x20-\x7e]+\n$/, 'one ASCII line');
  assert.equal((JSON.parse(raw) as { subject: string }).subject, 'a b c — ü', 'and it round-trips');
});

void test('read: lines after an offset, the offset after the last complete line, nothing new = same offset', async () => {
  const { log } = await fresh();
  assert.deepEqual(await log.read(0), { lines: [], next: 0 }, 'no file yet');
  await log.append(ev('one'));
  await log.append(ev('two'));
  const first = await log.read(0);
  assert.equal(first.lines.length, 2);
  assert.match(first.lines[1]!, /two/);
  const again = await log.read(first.next);
  assert.deepEqual(again, { lines: [], next: first.next });
  await log.append(ev('three'));
  const more = await log.read(first.next);
  assert.equal(more.lines.length, 1);
  assert.match(more.lines[0]!, /three/);
});

void test('read: a stale or hostile offset starts over instead of failing', async () => {
  const { log } = await fresh();
  await log.append(ev('one'));
  for (const bad of [-1, 10_000_000, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 10]) {
    assert.equal((await log.read(bad)).lines.length, 1, String(bad));
  }
});

void test('read: a torn last line is not served, and the next append does not glue onto it', async () => {
  const { log, path } = await fresh();
  await log.append(ev('one'));
  await appendFile(path, '{"id":"torn'); // power cut mid-write
  const a = await log.read(0);
  assert.equal(a.lines.length, 1, 'only the complete line');
  await log.append(ev('two'));
  const b = await log.read(a.next);
  assert.equal(b.lines.length, 2, 'the torn fragment is its own (unparseable) line, `two` is intact');
  assert.match(b.lines[1]!, /two/);
  assert.doesNotThrow(() => JSON.parse(b.lines[1]!));
});

void test('read: one answer is capped, and asking again from `next` gets the rest without a gap', async () => {
  const { log } = await fresh();
  const big = 'x'.repeat(3900);
  for (let i = 0; i < 80; i++) await log.append(ev(`event ${String(i)}`, big));
  let offset = 0;
  const seen: string[] = [];
  for (let round = 0; round < 10; round++) {
    const { lines, next } = await log.read(offset);
    if (lines.length === 0) break;
    assert.ok(next - offset <= NOTIFY_MAX_ANSWER_BYTES);
    for (const l of lines) seen.push((JSON.parse(l) as { subject: string }).subject);
    offset = next;
  }
  assert.equal(seen.length, 80);
  assert.deepEqual(seen, Array.from({ length: 80 }, (_, i) => `event ${String(i)}`));
});

void test('append: concurrent appends are serialised, none lost or interleaved', async () => {
  const { log } = await fresh();
  await Promise.all(Array.from({ length: 40 }, (_, i) => log.append(ev(`n${String(i)}`))));
  const { lines } = await log.read(0);
  assert.equal(lines.length, 40);
  for (const l of lines) assert.doesNotThrow(() => JSON.parse(l));
});
