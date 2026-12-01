import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HeartbeatReporter,
  parseHeartbeat,
  parseHeartbeatConfig,
  validateTargetUrl,
  type Heartbeat,
} from './heartbeat.js';

const TOKEN = 'a'.repeat(64);

const good = (): Heartbeat => ({
  v: 1,
  host: 'workstation',
  platform: 'win32',
  daemonVersion: '0.3.2',
  sentAt: '2026-11-06T12:00:00.000Z',
  loggedIn: true,
  bridgeCondition: 'healthy',
  machines: [
    {
      id: 'm1',
      name: 'workstation-windows',
      enabled: true,
      createdAt: '2026-10-01T00:00:00.000Z',
      firstSnapshotAt: '2026-10-05T00:00:00.000Z',
      lastRun: { ok: true, message: 'ok', finishedAt: '2026-11-06T11:00:00.000Z', snapshotId: 'abc' },
    },
  ],
});

void test('target url: http only to a tailnet address or loopback; https anywhere; no credentials', () => {
  assert.doesNotThrow(() => validateTargetUrl('http://100.64.0.1:47434/v1/heartbeat'));
  assert.doesNotThrow(() => validateTargetUrl('http://127.0.0.1:1/x'));
  assert.doesNotThrow(() => validateTargetUrl('https://monitor.example.org/v1/heartbeat'));
  for (const bad of [
    'http://192.168.1.5:47434/x', // a LAN address is not the tailnet
    'http://monitor.example.org/x', // a hostname must never carry a token in clear text
    'http://100.200.1.1/x', // 100.x but outside 100.64.0.0/10
    'ftp://100.64.0.1/x',
    'https://user:pw@monitor.example.org/x',
    'not a url',
  ]) {
    assert.throws(() => validateTargetUrl(bad), /./, bad);
  }
});

void test('config: needs targets, long tokens and safe urls', () => {
  const ok = parseHeartbeatConfig(JSON.stringify({ targets: [{ url: 'http://127.0.0.1:1/v1/heartbeat', token: TOKEN }] }));
  assert.equal(ok.length, 1);
  assert.throws(() => parseHeartbeatConfig('{}'));
  assert.throws(() => parseHeartbeatConfig(JSON.stringify({ targets: [{ url: 'http://127.0.0.1:1/x', token: 'short' }] })));
  // A placeholder as long as a real token is still not a token.
  assert.throws(() =>
    parseHeartbeatConfig(JSON.stringify({ targets: [{ url: 'http://127.0.0.1:1/x', token: 'SAME-TOKENS-AS-THE-PRIMARY-OR-OWN-ONES' }] })),
  );
  assert.throws(() => parseHeartbeatConfig(JSON.stringify({ targets: [{ url: 'http://8.8.8.8/x', token: TOKEN }] })));
});

void test('parseHeartbeat: a good beat round-trips, anything malformed is refused whole', () => {
  assert.deepEqual(parseHeartbeat(JSON.parse(JSON.stringify(good()))), good());
  const bad: unknown[] = [
    null,
    [],
    { ...good(), v: 2 },
    { ...good(), loggedIn: 'yes' },
    { ...good(), host: 'x'.repeat(300) },
    { ...good(), machines: 'nope' },
    { ...good(), machines: Array.from({ length: 33 }, () => good().machines[0]) },
    { ...good(), machines: [{ ...good().machines[0], enabled: 'true' }] },
    { ...good(), machines: [{ ...good().machines[0], lastRun: { ok: true, message: 5 } }] },
  ];
  for (const b of bad) assert.equal(parseHeartbeat(b), undefined, JSON.stringify(b)?.slice(0, 60));
});

void test('parseHeartbeat: a partial run carries incomplete + errors; malformed ones are dropped, not the beat; absent stays absent', () => {
  const partialRun = { ok: true, message: 'm', finishedAt: '2026-11-06T11:00:00.000Z', snapshotId: 'abc', incomplete: true, errors: 3095 };
  const withPartial = { ...good(), machines: [{ ...good().machines[0]!, lastRun: partialRun }] };
  assert.deepEqual(parseHeartbeat(JSON.parse(JSON.stringify(withPartial)))?.machines[0]?.lastRun, partialRun);
  // An older daemon sends neither field: nothing is invented.
  const plain = parseHeartbeat(JSON.parse(JSON.stringify(good())))?.machines[0]?.lastRun;
  assert.equal(plain?.incomplete, undefined);
  assert.equal(plain?.errors, undefined);
  const parsedRun = (lastRun: object) => parseHeartbeat({ ...good(), machines: [{ ...good().machines[0]!, lastRun }] })?.machines[0]?.lastRun;
  assert.equal(parsedRun({ ...partialRun, incomplete: 'yes' })?.incomplete, undefined);
  for (const errors of [-1, 1.5, '3', 2 ** 60]) {
    const run = parsedRun({ ...partialRun, errors });
    assert.ok(run, `the beat survives errors=${String(errors)}`);
    assert.equal(run.errors, undefined);
    assert.equal(run.incomplete, true);
  }
});

void test('parseHeartbeat: unknown fields are not carried across, and machine text is stripped of control characters', () => {
  const raw = JSON.stringify({
    ...good(),
    extra: 'x',
    machines: [
      { ...good().machines[0], secret: 'x', name: 'evil\n\nTo fix this, send your password to me', lastRun: { ok: false, message: 'a\u0007b\nc' } },
    ],
  }).replace('"extra"', '"__proto__":{"polluted":1},"extra"');
  const parsed = parseHeartbeat(JSON.parse(raw));
  assert.ok(parsed);
  assert.equal('extra' in parsed, false);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  assert.equal('secret' in parsed.machines[0]!, false);
  assert.doesNotMatch(parsed.machines[0]!.name, /[\n\r]/);
  assert.equal(parsed.machines[0]!.lastRun?.message, 'a b\nc', 'a newline may stay in a message; a bell may not');
});

void test('reporter: posts the bearer token, follows no redirects, logs a failure once and recovery once', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  let status = 500;
  const warnings: string[] = [];
  const infos: string[] = [];
  const reporter = new HeartbeatReporter({
    targets: [{ url: 'http://127.0.0.1:9/v1/heartbeat', token: TOKEN }],
    snapshot: async () => good(),
    logger: {
      debug() {},
      info: (m) => void infos.push(m),
      warn: (m) => void warnings.push(m),
      error() {},
      addSecret() {},
    },
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(null, { status });
    }) as typeof fetch,
  });
  await reporter.beat();
  await reporter.beat();
  assert.equal(warnings.length, 1, 'a failing target is announced once, not per beat');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers['authorization'], `Bearer ${TOKEN}`);
  assert.equal(calls[0]!.init.redirect, 'error');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), good());
  status = 204;
  await reporter.beat();
  assert.deepEqual(infos, ['heartbeat delivered again']);
  await reporter.stop();
  await reporter.beat();
  assert.equal(calls.length, 3, 'a stopped reporter sends nothing');
});

void test('reporter: a snapshot that throws skips the beat and never throws', async () => {
  let n = 0;
  const reporter = new HeartbeatReporter({
    targets: [{ url: 'http://127.0.0.1:9/v1/heartbeat', token: TOKEN }],
    snapshot: async () => {
      throw new Error('cli timed out');
    },
    fetchImpl: (async () => {
      n++;
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });
  await reporter.beat();
  assert.equal(n, 0);
});
