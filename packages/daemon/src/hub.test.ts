import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AlertMail } from './alerts.js';
import { HeartbeatReporter, type Heartbeat } from './heartbeat.js';
import { MONITOR_STATE_FILE, MonitorHub, NOTIFY_LOG_FILE, parseMonitorConfig, type MonitorConfig } from './hub.js';

const H = 3_600_000;
const MIN = 60_000;
const T_ESP = 'e'.repeat(64);
const T_LAU = '1'.repeat(64);
const T_NOTIFY = 'a'.repeat(64);

const configJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    listen: '127.0.0.1',
    port: 0,
    alert: { to: ['me@example.org'], from: 'LowScramble <a@b.c>' },
    machines: [
      { name: 'homeserver', token: T_ESP, offlineAfterHours: 2 },
      { name: 'workstation', token: T_LAU, offlineAfterHours: 72 },
    ],
    ...over,
  });

const beat = (over: Partial<Heartbeat> = {}): Heartbeat => ({
  v: 1,
  host: 'whatever',
  platform: 'linux',
  daemonVersion: '0.3.2',
  sentAt: new Date().toISOString(),
  loggedIn: true,
  bridgeCondition: 'healthy',
  machines: [],
  ...over,
});

interface Rig {
  hub: MonitorHub;
  sent: AlertMail[];
  advance(ms: number): void;
  post(token: string | undefined, body: unknown, headers?: Record<string, string>): Promise<number>;
  stateDir: string;
  config: MonitorConfig;
}

async function rig(
  opts: { config?: string; fetchImpl?: typeof fetch; stateDir?: string; start?: number; send?: (mail: AlertMail) => Promise<void> } = {},
): Promise<Rig> {
  const stateDir = opts.stateDir ?? (await mkdtemp(join(tmpdir(), 'hub-')));
  const config = parseMonitorConfig(opts.config ?? configJson());
  const sent: AlertMail[] = [];
  let now = opts.start ?? Date.parse('2026-11-06T12:00:00Z');
  const hub = new MonitorHub({
    config,
    listenHost: '127.0.0.1',
    stateDir,
    apiKey: 'resend-key-123',
    send: opts.send ?? (async (mail) => void sent.push(mail)),
    now: () => now,
    autoTick: false,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
  });
  await hub.start();
  return {
    hub,
    sent,
    stateDir,
    config,
    advance: (ms) => {
      now += ms;
    },
    post: async (token, body, headers = {}) => {
      try {
        const res = await fetch(`http://127.0.0.1:${String(hub.port)}/v1/heartbeat`, {
          method: 'POST',
          headers: {
            ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
            'content-type': 'application/json',
            ...headers,
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        });
        await res.arrayBuffer();
        return res.status;
      } catch {
        return -1; // the server hung up on us (an oversized body)
      }
    },
  };
}

// ── config ──────────────────────────────────────────────────────────────────

void test('config: a wildcard or LAN listen address is refused; tokens must be long and unique', () => {
  assert.doesNotThrow(() => parseMonitorConfig(configJson()));
  assert.doesNotThrow(() => parseMonitorConfig(configJson({ listen: '100.64.0.1' })));
  assert.doesNotThrow(() => parseMonitorConfig(configJson({ listen: 'tailscale' })));
  for (const listen of ['0.0.0.0', '192.168.1.5', '::', 'localhost', 'monitor.example.org']) {
    assert.throws(() => parseMonitorConfig(configJson({ listen })), /./, listen);
  }
  assert.throws(() => parseMonitorConfig(configJson({ machines: [{ name: 'a', token: 'short' }] })));
  assert.throws(() => parseMonitorConfig(configJson({ machines: [{ name: 'a', token: 'SAME-TOKENS-AS-THE-PRIMARY-OR-OWN-ONES' }] })));
  assert.throws(() => parseMonitorConfig(configJson({ role: 'standby', primaryUrl: 'http://192.168.1.5:47434' })));
  assert.throws(() =>
    parseMonitorConfig(
      configJson({
        machines: [
          { name: 'a', token: T_ESP },
          { name: 'b', token: T_ESP },
        ],
      }),
    ),
  );
  assert.throws(() => parseMonitorConfig(configJson({ machines: [{ name: '../x', token: T_ESP }] })));
  assert.throws(() => parseMonitorConfig(configJson({ machines: [] })));
  assert.throws(() => parseMonitorConfig(configJson({ alert: { to: ['nope'], from: 'x' } })));
  assert.throws(() => parseMonitorConfig(configJson({ role: 'standby' })), /primaryUrl/);
});

// ── the receiver ────────────────────────────────────────────────────────────

void test('receiver: authenticates before reading, validates strictly, rate limits a valid token', async () => {
  const r = await rig();
  try {
    assert.equal(await r.post(undefined, beat()), 401);
    assert.equal(await r.post('f'.repeat(64), beat()), 401);
    assert.equal(await r.post(T_ESP, '{not json'), 400);
    assert.equal(await r.post(T_ESP, { ...beat(), loggedIn: 'maybe' }), 400);
    assert.equal(await r.post(T_ESP, beat(), { 'content-type': 'text/plain' }), 415);
    const big = await r.post(T_ESP, 'x'.repeat(300 * 1024));
    assert.ok(big === 413 || big === -1, `oversized body must be refused, got ${String(big)}`);
    assert.equal(await r.post(T_ESP, beat()), 204);
    assert.equal(await r.post(T_ESP, beat()), 429, 'a valid token may not flood');
    const health = await fetch(`http://127.0.0.1:${String(r.hub.port)}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    assert.equal((await fetch(`http://127.0.0.1:${String(r.hub.port)}/nope`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${String(r.hub.port)}/v1/heartbeat`)).status, 405);
  } finally {
    await r.hub.stop();
  }
});

// ── judging ─────────────────────────────────────────────────────────────────

void test('hub: welcome once; silence past the allowance mails ONCE as the machine named in config; a beat resolves it', async () => {
  const r = await rig();
  try {
    assert.equal(await r.post(T_ESP, beat({ host: 'i-am-lying' })), 204);
    await r.hub.tick();
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0]!.subject, /central monitor is on/);

    // homeserver (allowed 2 h) goes quiet; workstation (allowed 72 h) never reported but is inside its allowance.
    for (let i = 0; i < 4; i++) {
      r.advance(1 * H);
      await r.hub.tick();
    }
    const offline = r.sent.filter((m) => /homeserver has stopped reporting/.test(m.subject));
    assert.equal(offline.length, 1, 'homeserver is reported once, as "homeserver" — never as the host it claimed');
    assert.ok(!r.sent.some((m) => /workstation/.test(m.subject)), 'a laptop inside its allowance is not an incident');
    assert.deepEqual(r.sent[1]!.to, ['me@example.org']);

    r.advance(10 * MIN);
    assert.equal(await r.post(T_ESP, beat()), 204);
    await r.hub.tick();
    assert.ok(r.sent.some((m) => /resolved — homeserver has stopped reporting/.test(m.subject)));
  } finally {
    await r.hub.stop();
  }
});

void test('hub: a laptop past its own (long) allowance is reported', async () => {
  const r = await rig();
  try {
    await r.post(T_LAU, beat());
    await r.hub.tick();
    for (let d = 0; d < 4; d++) {
      r.advance(24 * H);
      await r.hub.tick();
    }
    assert.ok(r.sent.some((m) => /workstation has stopped reporting/.test(m.subject)));
  } finally {
    await r.hub.stop();
  }
});

void test('hub: a reported logged-out state mails the steps after its grace period', async () => {
  const r = await rig();
  try {
    await r.hub.tick(); // welcome
    for (let i = 0; i < 4; i++) {
      assert.equal(await r.post(T_LAU, beat({ platform: 'win32', loggedIn: false })), 204);
      await r.hub.tick();
      r.advance(6_000 + 5 * MIN);
    }
    const m = r.sent.find((x) => /workstation is logged out of Scramble/.test(x.subject));
    assert.ok(m, 'mailed');
    assert.match(m.text, /tray icon/);
  } finally {
    await r.hub.stop();
  }
});

void test('hub: going quiet does not "resolve" what was open — it only adds the offline report once the allowance is crossed', async () => {
  const r = await rig();
  try {
    await r.hub.tick();
    for (let i = 0; i < 4; i++) {
      await r.post(T_ESP, beat({ bridgeCondition: 'unreachable' }));
      await r.hub.tick();
      r.advance(6_000 + 8 * MIN);
    }
    assert.ok(r.sent.some((m) => /bridge is unreachable/.test(m.subject)));
    const mailed = r.sent.length;
    // The machine stops reporting. homeserver is allowed 2 h: inside it, nothing at all may be said.
    for (let i = 0; i < 3; i++) {
      r.advance(30 * MIN);
      await r.hub.tick();
    }
    assert.equal(r.sent.length, mailed, 'silence inside the allowance is not news, and not a resolution');
    for (let i = 0; i < 4; i++) {
      r.advance(30 * MIN);
      await r.hub.tick();
    }
    assert.ok(r.sent.some((m) => /homeserver has stopped reporting/.test(m.subject)), 'past the allowance it is reported');
    assert.ok(!r.sent.some((m) => /resolved/.test(m.subject)), 'and nothing the machine could not confirm was resolved');
  } finally {
    await r.hub.stop();
  }
});

void test('hub: a monitor restart is not read as every machine having gone dark', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'hub-'));
  const start = Date.parse('2026-11-06T12:00:00Z');
  // The previous run last heard homeserver 30 hours ago and then died.
  await writeFile(
    join(stateDir, MONITOR_STATE_FILE),
    JSON.stringify({ version: 1, welcomed: true, lastSeen: { homeserver: start - 30 * H }, beats: {} }),
  );
  const r = await rig({ stateDir, start });
  try {
    await r.hub.tick();
    assert.equal(r.sent.length, 0, 'nothing could have been received while the monitor was down');
    r.advance(3 * H);
    await r.hub.tick();
    assert.ok(r.sent.some((m) => /homeserver has stopped reporting/.test(m.subject)), 'but silence counts from the restart');
  } finally {
    await r.hub.stop();
  }
});

void test('hub: a monitor restart does not resolve an offline report that was already open', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'hub-'));
  const start = Date.parse('2026-11-06T12:00:00Z');
  const first = await rig({ stateDir, start });
  try {
    await first.post(T_ESP, beat());
    await first.hub.tick();
    first.advance(3 * H);
    await first.hub.tick();
    assert.equal(first.sent.filter((m) => /homeserver has stopped reporting/.test(m.subject)).length, 1);
  } finally {
    await first.hub.stop();
  }
  // The monitor is restarted 10 minutes later; homeserver was ALREADY past its allowance when it went down.
  const second = await rig({ stateDir, start: start + 3 * H + 10 * MIN });
  try {
    await second.hub.tick();
    second.advance(5 * MIN);
    await second.hub.tick();
    assert.ok(!second.sent.some((m) => /resolved/.test(m.subject)), 'a restart is not a recovery');
    assert.ok(!second.sent.some((m) => /homeserver has stopped reporting/.test(m.subject)), 'and not a second alert either');
    await second.post(T_ESP, beat());
    await second.hub.tick();
    assert.ok(second.sent.some((m) => /resolved — homeserver has stopped reporting/.test(m.subject)), 'a real beat resolves it');
  } finally {
    await second.hub.stop();
  }
});

// ── delivery safety ─────────────────────────────────────────────────────────

void test('hub: /healthz is 503 when rounds stop completing or mail keeps failing', async () => {
  let failing = true;
  const r = await rig({
    send: async () => {
      if (failing) throw new Error('resend down');
    },
  });
  const health = async (): Promise<number> => (await fetch(`http://127.0.0.1:${String(r.hub.port)}/healthz`)).status;
  try {
    assert.equal(await health(), 200);
    r.advance(6 * MIN); // no round has completed for longer than a standby may trust
    assert.equal(await health(), 503, 'answering is not working');
    // The welcome mail is the first thing owed; with Resend down it is retried every round.
    for (let i = 0; i < 3; i++) {
      await r.hub.tick();
      r.advance(1 * MIN);
    }
    assert.equal(await health(), 503, 'three failed sends in a row');
    failing = false;
    r.advance(1 * MIN);
    await r.hub.tick();
    assert.equal(await health(), 200, 'a send that goes through clears it');
  } finally {
    await r.hub.stop();
  }
});

void test('hub: a machine that flaps cannot flood the inbox — hourly budget, one digest', async () => {
  const cfg = configJson({ machines: [{ name: 'homeserver', token: T_ESP, offlineAfterHours: 0.05 }] });
  const r = await rig({ config: cfg });
  try {
    await r.hub.tick(); // welcome (its own budget)
    for (let i = 0; i < 9; i++) {
      assert.equal(await r.post(T_ESP, beat()), 204);
      await r.hub.tick();
      r.advance(4 * MIN); // past the 3-minute allowance
      await r.hub.tick(); // offline
      r.advance(6_000);
    }
    const machineMails = r.sent.filter((m) => /homeserver/.test(m.subject) && !/unusual number/.test(m.subject));
    assert.ok(machineMails.length <= 12, `at most 12 per hour, got ${String(machineMails.length)}`);
    assert.equal(r.sent.filter((m) => /unusual number of alerts/.test(m.subject)).length, 1, 'exactly one digest');
  } finally {
    await r.hub.stop();
  }
});

void test('hub: stop() is idempotent, also while a round is running', async () => {
  const r = await rig();
  const tick = r.hub.tick();
  await Promise.all([r.hub.stop(), r.hub.stop(), tick]);
  await r.hub.stop();
});

// ── standby ─────────────────────────────────────────────────────────────────

void test('standby: silent while the primary answers, speaks after the takeover time, hands back when it returns', async () => {
  let primaryUp = true;
  const fetchImpl = (async () => {
    if (!primaryUp) throw new Error('connect ECONNREFUSED');
    return new Response('{"ok":true}', { status: 200 });
  }) as typeof fetch;
  const cfg = configJson({ role: 'standby', primaryUrl: 'http://127.0.0.1:1', takeoverMinutes: 15 });
  const r = await rig({ config: cfg, fetchImpl });
  try {
    await r.post(T_ESP, beat());
    // The primary is fine, homeserver goes silent for 5 h: the standby must say NOTHING.
    for (let i = 0; i < 5; i++) {
      r.advance(1 * H);
      await r.hub.tick();
    }
    assert.equal(r.sent.length, 0);

    primaryUp = false;
    await r.hub.tick();
    assert.equal(r.sent.length, 0, 'not yet: the takeover time has not passed');
    r.advance(16 * MIN);
    await r.hub.tick();
    assert.ok(r.sent.some((m) => /primary monitor is not answering/.test(m.subject)));
    assert.ok(r.sent.some((m) => /homeserver has stopped reporting/.test(m.subject)), 'and it now carries the alerts');

    const count = r.sent.length;
    r.advance(5 * MIN);
    await r.hub.tick();
    assert.equal(r.sent.length, count, 'no repeats');

    primaryUp = true;
    r.advance(1 * MIN);
    await r.hub.tick();
    assert.ok(r.sent.some((m) => /primary monitor is back/.test(m.subject)));

    // The hand-back wipes what the standby opened, so a LATER takeover reports afresh instead of
    // staying quiet about an alert it believes it sent hours ago.
    const offlineBefore = r.sent.filter((m) => /homeserver has stopped reporting/.test(m.subject)).length;
    primaryUp = false;
    r.advance(1 * MIN);
    await r.hub.tick();
    r.advance(16 * MIN);
    await r.hub.tick();
    const offlineAfter = r.sent.filter((m) => /homeserver has stopped reporting/.test(m.subject)).length;
    assert.equal(offlineAfter, offlineBefore + 1, 'second takeover alerts again');
  } finally {
    await r.hub.stop();
  }
});

// ── end to end: the real reporter against the real receiver ─────────────────

void test('end to end: HeartbeatReporter -> MonitorHub over loopback', async () => {
  const r = await rig();
  try {
    const reporter = new HeartbeatReporter({
      targets: [{ url: `http://127.0.0.1:${String(r.hub.port)}/v1/heartbeat`, token: T_LAU }],
      snapshot: async () => beat({ host: 'workstation', platform: 'win32', loggedIn: false }),
    });
    await reporter.beat();
    // It was accepted: a second immediate beat is rate limited, which only happens for an accepted one.
    assert.equal(await r.post(T_LAU, beat()), 429);
    // ...and the hub recorded WHO it was by token: a persisted last-seen under the configured name.
    await r.hub.tick();
    const saved = JSON.parse(await readFile(join(r.stateDir, MONITOR_STATE_FILE), 'utf8')) as { lastSeen: Record<string, number> };
    assert.ok(typeof saved.lastSeen['workstation'] === 'number');
    assert.equal(saved.lastSeen['whatever'], undefined);
    await reporter.stop();
  } finally {
    await r.hub.stop();
  }
});

// ── an attached notification hub ────────────────────────────────────────────

const withNotify = (): string => configJson({ notify: { token: T_NOTIFY } });

void test('config: notify.token is optional, but when present must be a real token that no machine uses', () => {
  assert.equal(parseMonitorConfig(configJson()).notify, undefined);
  assert.deepEqual(parseMonitorConfig(withNotify()).notify, { token: T_NOTIFY });
  assert.throws(() => parseMonitorConfig(configJson({ notify: { token: 'short' } })), /notify.token/);
  assert.throws(() => parseMonitorConfig(configJson({ notify: {} })), /notify.token/);
  assert.throws(() => parseMonitorConfig(configJson({ notify: [] })), /notify/);
  assert.throws(() => parseMonitorConfig(configJson({ notify: { token: T_ESP } })), /differ/);
});

async function pull(r: Rig, token: string | undefined, query = '', method = 'GET'): Promise<{ status: number; lines: string[] }> {
  const res = await fetch(`http://127.0.0.1:${String(r.hub.port)}/v1/alerts${query}`, {
    method,
    headers: token !== undefined ? { authorization: `Bearer ${token}` } : {},
  });
  const text = await res.text();
  return { status: res.status, lines: text.split('\n').filter((l) => l !== '') };
}

void test('hub export: without notify there is no endpoint at all', async () => {
  const r = await rig();
  try {
    assert.equal((await pull(r, T_NOTIFY)).status, 404);
  } finally {
    await r.hub.stop();
  }
});

void test('hub export: its own token only, GET only, offset must be a plain number', async () => {
  const r = await rig({ config: withNotify() });
  try {
    assert.equal((await pull(r, undefined)).status, 401);
    assert.equal((await pull(r, 'b'.repeat(64))).status, 401);
    assert.equal((await pull(r, T_ESP)).status, 401, 'a machine token does not read alerts');
    assert.equal((await pull(r, T_NOTIFY, '', 'POST')).status, 405);
    assert.equal((await pull(r, T_NOTIFY, '?offset=-1')).status, 400);
    assert.equal((await pull(r, T_NOTIFY, '?offset=abc')).status, 400);
    assert.equal((await pull(r, T_NOTIFY, '?offset=1e9')).status, 400);
    const ok = await pull(r, T_NOTIFY);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.lines, ['{"_next_offset":0}'], 'an empty log answers with just the offset');
    // and the heartbeat endpoint does not take the alert token
    assert.equal(await r.post(T_NOTIFY, beat()), 401);
  } finally {
    await r.hub.stop();
  }
});

void test('hub export: non-urgent alerts are logged not mailed; urgent ones are mailed AND logged; resolved pairs by key', async () => {
  const r = await rig({ config: withNotify() });
  try {
    await r.hub.tick(); // welcome mail (the monitor's own)
    // workstation: bridge dead (warn) + logged out (urgent), both past their grace
    for (let i = 0; i < 6; i++) {
      assert.equal((await pull(r, T_NOTIFY)).status, 200, 'the hub is pulling');
      assert.equal(await r.post(T_LAU, beat({ platform: 'win32', loggedIn: false, bridgeCondition: 'unreachable' })), 204);
      await r.hub.tick();
      r.advance(6_000 + 5 * MIN);
    }
    assert.ok(r.sent.some((m) => /workstation is logged out of Scramble/.test(m.subject)), 'urgent keeps its direct mail');
    assert.ok(!r.sent.some((m) => /bridge is unreachable/.test(m.subject)), 'the warn is not mailed');

    const got = await pull(r, T_NOTIFY);
    assert.equal(got.status, 200);
    const next = (JSON.parse(got.lines.at(-1)!) as { _next_offset: number })._next_offset;
    const events = got.lines.slice(0, -1).map((l) => JSON.parse(l) as Record<string, unknown>);
    const byKey = new Map(events.map((e) => [e['key'], e]));
    const bridge = byKey.get('lowscramble|workstation|bridge-dead');
    const out = byKey.get('lowscramble|workstation|logged-out');
    assert.ok(bridge && out, 'both were logged');
    assert.deepEqual([bridge['severity'], bridge['state'], bridge['source'], bridge['host']], ['warn', 'fail', 'lowscramble', 'workstation']);
    assert.deepEqual([out['severity'], out['state'], out['urgent_mailed']], ['urgent', 'fail', true]);
    assert.doesNotMatch(String(bridge['subject']), /^\[LowScramble\]/);

    // it all clears
    r.advance(6_000);
    await pull(r, T_NOTIFY);
    assert.equal(await r.post(T_LAU, beat()), 204);
    await r.hub.tick();
    const after = await pull(r, T_NOTIFY, `?offset=${String(next)}`);
    const resolved = after.lines.slice(0, -1).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(resolved.map((e) => [e['key'], e['state']]).sort(), [
      ['lowscramble|workstation|bridge-dead', 'ok'],
      ['lowscramble|workstation|logged-out', 'ok'],
    ]);
    assert.ok(!r.sent.some((m) => /resolved/.test(m.subject)), 'no resolved mail either');
    // nothing new: the offset does not move and nothing repeats
    const last = (JSON.parse(after.lines.at(-1)!) as { _next_offset: number })._next_offset;
    assert.deepEqual((await pull(r, T_NOTIFY, `?offset=${String(last)}`)).lines, [`{"_next_offset":${String(last)}}`]);
  } finally {
    await r.hub.stop();
  }
});

void test('hub export: when the log cannot be written the alert is mailed the old way', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'hub-'));
  // a DIRECTORY where the log file should be: every append fails
  await mkdir(join(stateDir, NOTIFY_LOG_FILE));
  const r = await rig({ config: withNotify(), stateDir });
  try {
    await r.hub.tick();
    for (let i = 0; i < 6; i++) {
      await pull(r, T_NOTIFY);
      await r.post(T_LAU, beat({ bridgeCondition: 'unreachable' }));
      await r.hub.tick();
      r.advance(6_000 + 5 * MIN);
    }
    assert.ok(r.sent.some((m) => /bridge is unreachable/.test(m.subject)), 'fell back to the direct mail');
  } finally {
    await r.hub.stop();
  }
});

void test('hub export: when nobody pulls the log, alerts are mailed the old way instead of piling up unread', async () => {
  const r = await rig({ config: withNotify() });
  try {
    await r.hub.tick();
    // an unauthorised caller does not count as the hub
    for (let i = 0; i < 12; i++) {
      await pull(r, 'b'.repeat(64));
      await r.post(T_LAU, beat({ bridgeCondition: 'unreachable' }));
      await r.hub.tick();
      r.advance(6_000 + 5 * MIN);
    }
    assert.ok(r.sent.some((m) => /bridge is unreachable/.test(m.subject)), 'mailed because the log is unread');
    assert.deepEqual((await pull(r, T_NOTIFY)).lines.length, 1, 'and nothing was written into the void (just the offset line)');
  } finally {
    await r.hub.stop();
  }
});

void test('hub export: a hub that comes back after a gap gets the alerts logged from then on', async () => {
  const r = await rig({ config: withNotify() });
  try {
    await r.hub.tick();
    r.advance(40 * MIN); // no pull for 40 minutes: stale
    await r.post(T_LAU, beat({ bridgeCondition: 'unreachable' }));
    await pull(r, T_NOTIFY); // the hub is back
    for (let i = 0; i < 6; i++) {
      await pull(r, T_NOTIFY);
      r.advance(6_000 + 5 * MIN);
      await r.post(T_LAU, beat({ bridgeCondition: 'unreachable' }));
      await r.hub.tick();
    }
    const got = await pull(r, T_NOTIFY);
    assert.ok(got.lines.some((l) => /bridge-dead/.test(l)), 'logged again');
    assert.ok(!r.sent.some((m) => /bridge is unreachable/.test(m.subject)), 'not mailed');
  } finally {
    await r.hub.stop();
  }
});
