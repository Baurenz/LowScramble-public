import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AlertMonitor,
  evaluateConditions,
  loginSteps,
  resendSender,
  type AlertConfig,
  type AlertMail,
  type AlertSnapshot,
  type BaseSnapshot,
  type MachineAlertInput,
} from './alerts.js';

const H = 3_600_000;
const NOW = Date.parse('2026-11-06T12:00:00Z');
const iso = (agoMs: number): string => new Date(NOW - agoMs).toISOString();

function machine(over: Partial<MachineAlertInput> = {}): MachineAlertInput {
  return {
    id: 'm1',
    name: 'workstation-windows',
    enabled: true,
    createdAt: iso(30 * 24 * H),
    firstSnapshotAt: iso(20 * 24 * H),
    ...over,
  };
}

function snap(over: Partial<AlertSnapshot> = {}): AlertSnapshot {
  return {
    host: 'workstation',
    platform: 'win32',
    now: NOW,
    loggedIn: true,
    bridgeCondition: 'healthy',
    machines: [machine()],
    lastSuccessAt: new Map([['m1', NOW - 2 * H]]),
    openFailures: new Map(),
    ...over,
  };
}

const CONFIG: AlertConfig = { to: ['me@example.org'], from: 'LowScramble <a@b.c>', apiKey: 'key-123', staleMs: 36 * H };

void test('conditions: a healthy machine raises nothing', () => {
  assert.deepEqual(evaluateConditions(snap(), 36 * H), []);
});

void test('conditions: logged out carries the steps for that platform', () => {
  const [c] = evaluateConditions(snap({ loggedIn: false }), 36 * H);
  assert.equal(c?.key, 'logged-out');
  assert.match(c!.body, /tray icon/);
  assert.match(c!.body, /lowscramble login/);
  assert.doesNotMatch(loginSteps('homeserver', 'linux'), /tray icon → Open\)/);
  assert.match(loginSteps('homeserver', 'linux'), /ssh homeserver/);
});

void test('conditions: Scramble being down or the bridge being busy is NOT an alert', () => {
  for (const bridgeCondition of ['upstream-down', 'saturated', 'starting', 'stopped', 'healthy', 'logged-out']) {
    assert.deepEqual(evaluateConditions(snap({ bridgeCondition }), 36 * H), [], bridgeCondition);
  }
  for (const bridgeCondition of ['unreachable', 'crash-loop', 'auth-failed', 'degraded']) {
    assert.equal(evaluateConditions(snap({ bridgeCondition }), 36 * H)[0]?.key, 'bridge-dead');
  }
});

void test('conditions: stale only once the threshold is crossed, and not for a disabled machine', () => {
  const fresh = snap({ lastSuccessAt: new Map([['m1', NOW - 35 * H]]) });
  assert.deepEqual(evaluateConditions(fresh, 36 * H), []);
  const old = snap({ lastSuccessAt: new Map([['m1', NOW - 40 * H]]) });
  assert.equal(evaluateConditions(old, 36 * H)[0]?.key, 'stale:m1');
  const off = snap({ lastSuccessAt: old.lastSuccessAt, machines: [machine({ enabled: false })] });
  assert.deepEqual(evaluateConditions(off, 36 * H), []);
});

void test('conditions: a seeding machine is fine for days, stalled after ten', () => {
  const seeding = (days: number): AlertSnapshot => {
    const { firstSnapshotAt: _drop, ...rest } = machine({ createdAt: iso(days * 24 * H) });
    void _drop;
    return snap({ machines: [rest] });
  };
  assert.deepEqual(evaluateConditions(seeding(5), 36 * H), []);
  assert.equal(evaluateConditions(seeding(11), 36 * H)[0]?.key, 'seed-stalled:m1');
});

void test('conditions: a failed run alerts, a quota/user stop does not', () => {
  const open = snap({ openFailures: new Map([['m1', 'restic exited 1']]) });
  assert.ok(evaluateConditions(open, 36 * H).some((c) => c.key === 'backup-failed:m1'));
  // ...but not on top of a bigger cause that is already being reported.
  for (const over of [{ loggedIn: false }, { bridgeCondition: 'upstream-down' }, { bridgeCondition: 'unreachable' }] as const) {
    assert.ok(!evaluateConditions({ ...open, ...over }, 36 * H).some((c) => c.key === 'backup-failed:m1'));
  }
});

async function harness(initial: BaseSnapshot) {
  const dir = await mkdtemp(join(tmpdir(), 'alerts-'));
  const statePath = join(dir, 'alerts-state.json');
  const sent: AlertMail[] = [];
  let now = NOW;
  let current = initial;
  let failSend = false;
  const monitor = (): AlertMonitor =>
    new AlertMonitor({
      config: CONFIG,
      statePath,
      send: async (mail) => {
        if (failSend) throw new Error('boom');
        sent.push(mail);
      },
      snapshot: async () => current,
      now: () => now,
    });
  return {
    monitor,
    sent,
    statePath,
    advance: (ms: number): void => {
      now += ms;
    },
    set: (next: BaseSnapshot): void => {
      current = next;
    },
    failSends: (v: boolean): void => {
      failSend = v;
    },
  };
}

/** Let the daemon stay up for `ms`, ticking every 5 minutes like the real timer. */
async function soak(h: { advance(ms: number): void }, m: AlertMonitor, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 5 * 60_000) {
    h.advance(5 * 60_000);
    await m.tick();
  }
}

const base = (loggedIn: boolean): BaseSnapshot => ({
  host: 'workstation',
  platform: 'win32',
  loggedIn,
  bridgeCondition: 'healthy',
  machines: [machine({ firstSnapshotAt: iso(1 * H) })],
});

void test('monitor: grace period, one mail, no repeat, then a single resolved mail', async () => {
  const h = await harness(base(false));
  const m = h.monitor();
  await m.tick(); // welcome mail only; logged-out just started
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!.subject, /alerts are on/);

  h.advance(5 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 1, 'inside the grace period nothing is sent');

  h.advance(10 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1]!.subject, /logged out of Scramble/);

  h.advance(60 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2, 'no repeat inside 24 h');

  h.set(base(true));
  await m.tick();
  assert.equal(h.sent.length, 3);
  assert.match(h.sent[2]!.subject, /resolved/);
  await m.tick();
  assert.equal(h.sent.length, 3, 'resolved is said once');
});

void test('monitor: a blip that clears inside the grace period is never mailed', async () => {
  const h = await harness(base(false));
  const m = h.monitor();
  await m.tick();
  h.advance(3 * 60_000);
  h.set(base(true));
  await m.tick();
  h.advance(20 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 1, 'only the welcome mail');
});

void test('monitor: a failed send is retried, not recorded as sent', async () => {
  const h = await harness(base(false));
  const m = h.monitor();
  await m.tick();
  h.advance(11 * 60_000);
  h.failSends(true);
  await m.tick();
  assert.equal(h.sent.length, 1);
  h.failSends(false);
  h.advance(60_000);
  await m.tick();
  assert.equal(h.sent.length, 2, 'the logged-out mail went out on the retry');
});

void test('monitor: state survives a restart — no second welcome, no re-sent alert', async () => {
  const h = await harness(base(false));
  const first = h.monitor();
  await first.tick();
  h.advance(11 * 60_000);
  await first.tick();
  assert.equal(h.sent.length, 2);

  const restarted = h.monitor();
  h.advance(60_000);
  await restarted.tick();
  assert.equal(h.sent.length, 2);
  assert.match(await readFile(h.statePath, 'utf8'), /logged-out/);
});

void test('monitor: learns the newest success from lastRun and goes stale from it', async () => {
  const h = await harness({
    ...base(true),
    machines: [machine({ lastRun: { ok: true, snapshotId: 's', finishedAt: iso(1 * H), message: 'ok' } })],
  });
  const m = h.monitor();
  await m.tick();
  // The run object then disappears (daemon restart) and 40 h pass: stale from the remembered success.
  h.set({ ...base(true), machines: [machine()] });
  h.advance(40 * H);
  await m.tick();
  await soak(h, m, 3 * H + 10 * 60_000);
  assert.ok(h.sent.some((x) => /newest restore point/.test(x.subject)));
});

void test('resend: posts JSON with the bearer key and throws on non-2xx without echoing the body', async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const ok = resendSender('k', (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch);
  await ok({ from: 'a@b.c', to: ['x@y.z'], subject: 's', text: 't' });
  assert.equal(seen?.url, 'https://api.resend.com/emails');
  assert.equal((seen!.init.headers as Record<string, string>)['authorization'], 'Bearer k');

  const bad = resendSender('k', (async () => new Response('secret-detail', { status: 403 })) as unknown as typeof fetch);
  await assert.rejects(
    () => bad({ from: 'a@b.c', to: ['x@y.z'], subject: 's', text: 't' }),
    (e: Error) => /HTTP 403/.test(e.message) && !/secret-detail/.test(e.message),
  );
});

void test('monitor: a failure stays open through a merely-stopped run and clears only on success', async () => {
  const failedRun = machine({ firstSnapshotAt: iso(1 * H), lastRun: { ok: false, message: 'restic exited 1' } });
  const h = await harness({ ...base(true), machines: [failedRun] });
  const m = h.monitor();
  await m.tick();
  await soak(h, m, 35 * 60_000);
  assert.ok(h.sent.some((x) => /last backup failed/.test(x.subject)));
  const count = h.sent.length;

  // Next run is quota-braked: not a recovery, so no "resolved".
  h.set({ ...base(true), machines: [machine({ firstSnapshotAt: iso(1 * H), lastRun: { ok: false, stopped: 'quota', message: 'braked' } })] });
  h.advance(5 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, count);

  h.set({ ...base(true), machines: [machine({ firstSnapshotAt: iso(1 * H), lastRun: { ok: true, snapshotId: 's', finishedAt: iso(0), message: 'ok' } })] });
  h.advance(5 * 60_000);
  await m.tick();
  assert.match(h.sent.at(-1)!.subject, /resolved .*last backup failed/);
});

void test('monitor: a session the CLI could not answer neither raises nor clears logged-out', async () => {
  const unknown = { ...base(true), loggedIn: 'unknown' as const };
  const h = await harness(unknown);
  const m = h.monitor();
  await m.tick();
  h.advance(60 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 1, 'only the welcome mail');

  h.set(base(false));
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2);
  h.set(unknown);
  h.advance(60_000);
  await m.tick();
  assert.equal(h.sent.length, 2, 'unknown must not send a "resolved"');
});

void test('monitor: after a long gap (machine was off) the grace period starts over', async () => {
  const h = await harness(base(false));
  const m = h.monitor();
  await m.tick();
  h.advance(5 * 60_000);
  await m.tick(); // logged-out seen, inside grace
  h.advance(2 * 24 * H); // daemon + machine down for two days
  await h.monitor().tick();
  assert.equal(h.sent.length, 1, 'no mail on the first tick back');
  h.advance(11 * 60_000);
  await h.monitor().tick();
  assert.equal(h.sent.length, 2);
});

void test('monitor: a failed "resolved" mail is retried', async () => {
  const h = await harness(base(false));
  const m = h.monitor();
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2);
  h.set(base(true));
  h.failSends(true);
  await m.tick();
  h.failSends(false);
  await m.tick();
  assert.match(h.sent.at(-1)!.subject, /resolved/);
});

void test('monitor: conditions of a disabled machine disappear without a "resolved" mail', async () => {
  const stale = machine({ firstSnapshotAt: iso(100 * H) });
  const h = await harness({ ...base(true), machines: [stale] });
  const m = h.monitor();
  await m.tick();
  await soak(h, m, 4 * H);
  const count = h.sent.length;
  assert.ok(h.sent.some((x) => /newest restore point/.test(x.subject)));
  h.set({ ...base(true), machines: [{ ...stale, enabled: false }] });
  await m.tick();
  assert.equal(h.sent.length, count);
});

void test('monitor: stop() waits for the tick in flight and blocks new ones', async () => {
  const h = await harness(base(true));
  const m = h.monitor();
  await m.stop();
  await m.tick();
  assert.equal(h.sent.length, 0);
});

// ── central-monitor additions ───────────────────────────────────────────────

void test('conditions: offline fires only past the allowed silence, and names the likely causes', () => {
  const quiet = snap({ silentForMs: 1 * H, silentAfterMs: 2 * H });
  assert.deepEqual(evaluateConditions(quiet, 36 * H), []);
  const [c] = evaluateConditions(snap({ silentForMs: 5 * H, silentAfterMs: 2 * H }), 36 * H);
  assert.equal(c?.key, 'offline');
  assert.equal(c?.graceMs, 0);
  assert.match(c!.body, /no restore points/i);
  assert.match(c!.body, /Tailscale/);
  // A snapshot without the central fields (a daemon-side caller) can never be "offline".
  assert.deepEqual(evaluateConditions(snap(), 36 * H), []);
});

void test('monitor: welcome:false sends no welcome, canSend:false holds mail unrecorded until allowed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alerts-'));
  const sent: AlertMail[] = [];
  let now = NOW;
  let allowed = false;
  const m = new AlertMonitor({
    config: CONFIG,
    statePath: join(dir, 's.json'),
    send: async (mail) => void sent.push(mail),
    snapshot: async () => base(false),
    now: () => now,
    welcome: false,
    canSend: () => allowed,
  });
  for (let i = 0; i < 6; i++) {
    now += 5 * 60_000;
    await m.tick();
  }
  assert.equal(sent.length, 0, 'held, not dropped');
  allowed = true;
  now += 5 * 60_000;
  await m.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.subject, /logged out of Scramble/);
});

void test('monitor: a bridge we cannot see keeps an open bridge-dead open instead of "resolving" it', async () => {
  const dead: BaseSnapshot = { ...base(true), bridgeCondition: 'unreachable' };
  const h = await harness(dead);
  const m = h.monitor();
  await soak(h, m, 30 * 60_000);
  assert.ok(h.sent.some((x) => /bridge is unreachable/.test(x.subject)));
  const before = h.sent.length;
  h.set({ ...dead, loggedIn: 'unknown', bridgeCondition: 'unknown', machines: [] });
  await soak(h, m, 30 * 60_000);
  assert.equal(h.sent.length, before, 'silence is not recovery');
});
