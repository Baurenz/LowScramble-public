import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AlertMonitor,
  evaluateConditions,
  loginSteps,
  PARTIAL_BIG_ERRORS,
  PARTIAL_REPEAT_RUNS,
  resendSender,
  runVerdictText,
  type AlertConfig,
  type AlertMail,
  type AlertNotice,
  type AlertSnapshot,
  type BaseSnapshot,
  type MachineAlertInput,
  type NotifyHandoff,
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
  for (const bridgeCondition of ['upstream-down', 'saturated', 'starting', 'stopped', 'healthy']) {
    assert.deepEqual(evaluateConditions(snap({ bridgeCondition }), 36 * H), [], bridgeCondition);
  }
  for (const bridgeCondition of ['unreachable', 'crash-loop', 'auth-failed', 'degraded']) {
    assert.equal(evaluateConditions(snap({ bridgeCondition }), 36 * H)[0]?.key, 'bridge-dead');
  }
});

void test('conditions: a bridge signed out by the server is logged out, even if the CLI still says signed in', () => {
  // Workstation 2026-12-10..21: `status` read the local session file (loggedIn true), the bridge got SessionKeyNotValid.
  const out = evaluateConditions(snap({ loggedIn: true, bridgeCondition: 'logged-out' }), 36 * H);
  assert.deepEqual(out.map((c) => c.key), ['logged-out']);
  assert.equal(out[0]!.severity, 'urgent');
  assert.match(out[0]!.subject, /logged out of Scramble/);
  assert.match(out[0]!.body, /no longer accepts/);
  assert.match(out[0]!.body, /tray icon/);
  // The CLI's own verdict keeps its own wording.
  assert.match(evaluateConditions(snap({ loggedIn: false }), 36 * H)[0]!.body, /has no Scramble session/);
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
  for (const over of [{ loggedIn: false }, { bridgeCondition: 'upstream-down' }, { bridgeCondition: 'unreachable' }, { bridgeCondition: 'logged-out' }] as const) {
    assert.ok(!evaluateConditions({ ...open, ...over }, 36 * H).some((c) => c.key === 'backup-failed:m1'));
  }
});

async function harness(initial: BaseSnapshot, notify?: NotifyHandoff) {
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
      ...(notify !== undefined ? { notify } : {}),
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

void test('conditions: a partial restore point alerts when it repeats or is big, never on one small run', () => {
  const p = (streak: number, errors: number) => snap({ partialRuns: new Map([['m1', { finishedAt: iso(H), streak, errors }]]) });
  assert.ok(!evaluateConditions(p(1, 1), 36 * H).some((c) => c.key === 'partial:m1'), 'one churned file once is not an incident');
  assert.ok(!evaluateConditions(p(1, PARTIAL_BIG_ERRORS - 1), 36 * H).some((c) => c.key === 'partial:m1'));
  const repeated = evaluateConditions(p(PARTIAL_REPEAT_RUNS, 1), 36 * H).find((c) => c.key === 'partial:m1');
  assert.ok(repeated);
  assert.match(repeated.subject, /missing 1 unreadable files/);
  assert.match(repeated.body, /The last 2 restore points/);
  assert.equal(repeated.severity ?? 'warn', 'warn', 'a restore point exists: not urgent');
  const big = evaluateConditions(p(1, 3095), 36 * H).find((c) => c.key === 'partial:m1');
  assert.match(big!.body, /^The last restore point .*3095 files/);
  // Not hidden behind a bigger cause: the restore point with its holes is what a restore would get.
  assert.ok(evaluateConditions({ ...p(2, 5), loggedIn: false }, 36 * H).some((c) => c.key === 'partial:m1'));
});

void test('runVerdictText: never a bare "ok" for a restore point with holes', () => {
  assert.equal(runVerdictText({ ok: true, message: 'm' }), 'ok');
  assert.equal(runVerdictText({ ok: true, incomplete: true, errors: 7, message: 'm' }), 'ok, partial (7 files unreadable)');
  assert.equal(runVerdictText({ ok: true, incomplete: true, message: 'm' }), 'ok, partial (some files unreadable)');
  assert.equal(runVerdictText({ ok: false, message: 'm' }), 'FAILED');
});

void test('monitor: partial runs are counted once each, mailed on the repeat, resolved by a complete run', async () => {
  const run = (finishedAgo: number, incomplete: boolean, extra: Partial<NonNullable<MachineAlertInput['lastRun']>> = {}) =>
    machine({
      lastRun: {
        ok: true,
        snapshotId: `s${String(finishedAgo)}`,
        finishedAt: iso(finishedAgo),
        message: 'Restore point created, but some files could not be read.',
        ...(incomplete ? { incomplete: true, errors: 1 } : {}),
        ...extra,
      },
    });
  const h = await harness({ ...base(true), machines: [run(2 * H, true)] });
  const m = h.monitor();
  await m.tick(); // welcome; first partial run counted (streak 1)
  await soak(h, m, 60 * 60_000); // the SAME run reported for an hour must not count again
  assert.ok(!h.sent.some((x) => /unreadable files/.test(x.subject)), 'one partial run is not mailed');

  // A failed run and a stopped run commit nothing: they neither count nor reset.
  h.set({ ...base(true), machines: [machine({ lastRun: { ok: false, stopped: 'quota', message: 'braked' } })] });
  await soak(h, m, 10 * 60_000);
  assert.ok(!h.sent.some((x) => /unreadable files/.test(x.subject)));

  h.set({ ...base(true), machines: [run(0, true)] }); // the next committed run is partial again
  await soak(h, m, 10 * 60_000);
  const mail = h.sent.find((x) => /unreadable files/.test(x.subject));
  assert.ok(mail, 'the repeat is mailed');
  assert.match(mail.text, /Last run: ok, partial \(1 files unreadable\)/);
  assert.match(await readFile(h.statePath, 'utf8'), /"partialRuns"/);

  // A restart keeps the streak (no second mail, no forgotten count).
  const restarted = h.monitor();
  const before = h.sent.length;
  await soak(h, restarted, 10 * 60_000);
  assert.equal(h.sent.length, before);

  h.advance(H);
  h.set({ ...base(true), machines: [run(0, false)] }); // a run that read everything
  await restarted.tick();
  assert.match(h.sent.at(-1)!.subject, /resolved .*unreadable files/);
});

void test('monitor: a machine disabled mid-streak starts from zero when it comes back', async () => {
  const partialAt = (ago: number, enabled = true) =>
    machine({ enabled, lastRun: { ok: true, snapshotId: `s${String(ago)}`, finishedAt: iso(ago), message: 'm', incomplete: true, errors: 1 } });
  const h = await harness({ ...base(true), machines: [partialAt(2 * H)] });
  const m = h.monitor();
  await m.tick(); // streak 1
  h.set({ ...base(true), machines: [partialAt(2 * H, false)] });
  await soak(h, m, 10 * 60_000); // disabled: forgotten
  h.set({ ...base(true), machines: [partialAt(0)] }); // back, one partial run
  await soak(h, m, 10 * 60_000);
  assert.ok(!h.sent.some((x) => /unreadable files/.test(x.subject)), 'one partial run after re-enabling is not a repeat');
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

// ── an attached notification hub ────────────────────────────────────────────

const failing = (ok: boolean): BaseSnapshot => ({
  ...base(true),
  machines: [
    machine({
      firstSnapshotAt: iso(1 * H),
      lastRun: ok
        ? { ok: true, message: 'fine', snapshotId: 's1', finishedAt: new Date(NOW + 3 * H).toISOString() }
        : { ok: false, message: 'restic exited 1' },
    }),
  ],
});

function hubRig(answer: (n: AlertNotice) => boolean | Promise<boolean> = () => true): { notices: AlertNotice[]; notify: NotifyHandoff } {
  const notices: AlertNotice[] = [];
  return {
    notices,
    notify: async (n) => {
      const ok = await answer(n);
      if (ok) notices.push(n);
      return ok;
    },
  };
}

void test('hub attached: a warn alert and its resolved go to the hub INSTEAD of mail, paired by key', async () => {
  const hub = hubRig();
  const h = await harness(failing(false), hub.notify);
  const m = h.monitor();
  await m.tick(); // welcome mail is the monitor's own and stays a mail
  const mails = h.sent.length;
  await soak(h, m, 35 * 60_000);
  assert.equal(h.sent.length, mails, 'no mail for a backup failure');
  assert.equal(hub.notices.length, 1);
  const n = hub.notices[0]!;
  assert.deepEqual([n.key, n.severity, n.state], ['backup-failed:m1', 'warn', 'fail']);
  assert.doesNotMatch(n.subject, /^\[LowScramble\]/, 'the mail prefix is not part of the event');
  assert.match(n.subject, /the last backup failed/);
  assert.match(n.body, /restic exited 1/);

  h.set(failing(true));
  h.advance(4 * H);
  await m.tick();
  assert.equal(hub.notices.length, 2);
  const r = hub.notices[1]!;
  assert.deepEqual([r.key, r.severity, r.state], ['backup-failed:m1', 'info', 'ok']);
  assert.match(r.subject, /^workstation: resolved — /);
  assert.equal(h.sent.length, mails, 'still no mail');
});

void test('hub attached: an urgent alert is still mailed at once, and handed over once with the mail result', async () => {
  const hub = hubRig();
  const h = await harness(base(false), hub.notify);
  const m = h.monitor();
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.ok(h.sent.some((x) => /logged out of Scramble/.test(x.subject)), 'direct mail went out');
  assert.equal(hub.notices.length, 1);
  assert.deepEqual([hub.notices[0]!.severity, hub.notices[0]!.state, hub.notices[0]!.mailed], ['urgent', 'fail', true]);
  await soak(h, m, 60 * 60_000);
  assert.equal(hub.notices.length, 1, 'no second hub copy while it stays open');

  h.set(base(true));
  await m.tick();
  assert.equal(hub.notices.length, 2);
  assert.deepEqual([hub.notices[1]!.severity, hub.notices[1]!.state], ['info', 'ok']);
  assert.ok(!h.sent.some((x) => /resolved/.test(x.subject)), 'the resolved goes to the hub, not by mail');
});

void test('hub attached: a failing urgent mail is retried, but the hub hears of it once', async () => {
  const hub = hubRig();
  const h = await harness(base(false), hub.notify);
  const m = h.monitor();
  await m.tick();
  h.failSends(true);
  h.advance(11 * 60_000);
  await m.tick();
  await soak(h, m, 30 * 60_000);
  assert.equal(hub.notices.length, 1, 'one urgent event although the mail was retried every tick');
  assert.equal(hub.notices[0]!.mailed, false);
  h.failSends(false);
  h.advance(5 * 60_000);
  await m.tick();
  assert.ok(h.sent.some((x) => /logged out of Scramble/.test(x.subject)), 'the mail finally went out');
  assert.equal(hub.notices.length, 1);
});

void test('hub attached: a hub that refuses or throws falls back to the direct mail', async () => {
  for (const answer of [() => false, () => Promise.reject(new Error('disk full'))]) {
    const hub = hubRig(answer);
    const h = await harness(failing(false), hub.notify);
    const m = h.monitor();
    await m.tick();
    await soak(h, m, 35 * 60_000);
    assert.ok(h.sent.some((x) => /the last backup failed/.test(x.subject)), 'mailed as before');
    assert.equal(hub.notices.length, 0);
  }
});

void test('hub attached: a standby that must stay quiet hands over nothing either', async () => {
  const hub = hubRig();
  const dir = await mkdtemp(join(tmpdir(), 'alerts-'));
  const m = new AlertMonitor({
    config: CONFIG,
    statePath: join(dir, 's.json'),
    send: async () => undefined,
    snapshot: async () => failing(false),
    now: () => NOW + 2 * H,
    welcome: false,
    canSend: () => false,
    notify: hub.notify,
  });
  await m.tick();
  assert.equal(hub.notices.length, 0);
});

void test('hub attached: an urgent hand-over the hub refuses is retried every tick until accepted, then never repeated', async () => {
  let open = false;
  const hub = hubRig(() => open);
  const h = await harness(base(false), hub.notify);
  const m = h.monitor();
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.ok(h.sent.some((x) => /logged out of Scramble/.test(x.subject)), 'the mail does not wait for the hub');
  await soak(h, m, 20 * 60_000);
  assert.equal(hub.notices.length, 0, 'hub refused so far');
  open = true;
  h.advance(5 * 60_000);
  await m.tick();
  assert.equal(hub.notices.length, 1);
  assert.deepEqual([hub.notices[0]!.severity, hub.notices[0]!.mailed], ['urgent', true]);
  await soak(h, m, 60 * 60_000);
  assert.equal(hub.notices.length, 1, 'accepted once, not repeated');
});

void test('hub attached: whatever the hub opened, the hub closes - retried while it is away, not mailed instead', async () => {
  let open = true;
  const hub = hubRig(() => open);
  const h = await harness(failing(false), hub.notify);
  const m = h.monitor();
  await m.tick();
  const mails = h.sent.length;
  await soak(h, m, 35 * 60_000);
  assert.equal(hub.notices.length, 1, 'the hub holds it open');

  open = false; // the hub goes away before the problem clears
  h.set(failing(true));
  h.advance(4 * H);
  await m.tick();
  await m.tick();
  assert.equal(hub.notices.length, 1);
  assert.equal(h.sent.length, mails, 'no resolved MAIL for something the hub owns');

  // the state survives a monitor restart: the new instance still knows the hub owes a close
  open = true;
  const restarted = h.monitor();
  h.advance(60_000);
  await restarted.tick();
  assert.equal(hub.notices.length, 2);
  assert.deepEqual([hub.notices[1]!.key, hub.notices[1]!.state], ['backup-failed:m1', 'ok']);
  await restarted.tick();
  assert.equal(hub.notices.length, 2, 'closed once');
});

void test('hub attached: an urgent alert whose mail kept failing still gets its close at the hub', async () => {
  const hub = hubRig();
  const h = await harness(base(false), hub.notify);
  const m = h.monitor();
  await m.tick();
  h.failSends(true);
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(hub.notices.length, 1);
  assert.equal(hub.notices[0]!.mailed, false);
  // fixed before the mail ever went out: nothing was mailed, so no mail "resolved" - but the hub is told
  h.set(base(true));
  await m.tick();
  assert.equal(hub.notices.length, 2);
  assert.deepEqual([hub.notices[1]!.key, hub.notices[1]!.state], ['logged-out', 'ok']);
  assert.ok(!h.sent.some((x) => /resolved/.test(x.subject)));
  // and a SECOND episode is handed over again (nothing remembers the first)
  h.failSends(false);
  h.set(base(false));
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(hub.notices.length, 3);
  assert.equal(hub.notices[2]!.state, 'fail');
});

void test('hub attached: reset() forgets what the hub was told too (the standby hands over to the primary)', async () => {
  const hub = hubRig();
  const h = await harness(base(false), hub.notify);
  const m = h.monitor();
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(hub.notices.length, 1);
  m.reset();
  h.set(base(true));
  await m.tick();
  assert.equal(hub.notices.length, 1, 'the entry is gone: no late, spurious close from the standby');
  h.set(base(false));
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(hub.notices.length, 2, 'a new episode is handed over again');
});

void test('hub attached: without a hub configured any more, an old hub-owned entry is closed by mail', async () => {
  const hub = hubRig();
  const h = await harness(failing(false), hub.notify);
  const first = h.monitor();
  await first.tick();
  await soak(h, first, 35 * 60_000);
  assert.equal(hub.notices.length, 1);
  // the owner removes the notify block from monitor.json
  const plain = await (async () => {
    const dir = h.statePath;
    return new AlertMonitor({
      config: CONFIG,
      statePath: dir,
      send: async (mail) => void h.sent.push(mail),
      snapshot: async () => failing(true),
      now: () => NOW + 5 * H,
      welcome: false,
    });
  })();
  await plain.tick();
  assert.ok(h.sent.some((x) => /resolved/.test(x.subject)), 'closed the old way, not stuck forever');
});

void test('monitor: bridge logged-out raises, survives a daemon restart, resolves once the bridge is healthy', async () => {
  const signedOutByServer = { ...base(true), bridgeCondition: 'logged-out' };
  const h = await harness(signedOutByServer);
  const m = h.monitor();
  await m.tick(); // welcome
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1]!.subject, /logged out of Scramble/);

  // Daemon restart: the bridge passes through `starting` with the stale local session still "signed in".
  h.set({ ...base(true), bridgeCondition: 'starting' });
  h.advance(60_000);
  await m.tick();
  h.set(signedOutByServer);
  h.advance(60 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2, 'a restart is neither a "resolved" nor a second alert');

  // Signed in again: the bridge comes up healthy.
  h.set(base(true));
  h.advance(60_000);
  await m.tick();
  assert.equal(h.sent.length, 3);
  assert.match(h.sent[2]!.subject, /resolved/);
});

void test('conditions: the bridge verdict counts even when the CLI could not be asked', () => {
  const out = evaluateConditions(snap({ loggedIn: 'unknown', bridgeCondition: 'logged-out' }), 36 * H);
  assert.deepEqual(out.map((c) => c.key), ['logged-out']);
});

void test('monitor: a bridge logged-out resolves when the bridge then sits deliberately stopped', async () => {
  const h = await harness({ ...base(true), bridgeCondition: 'logged-out' });
  const m = h.monitor();
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2);
  h.set({ ...base(true), bridgeCondition: 'stopped' });
  h.advance(60_000);
  await m.tick();
  assert.equal(h.sent.length, 3, '`stopped` is a verdict, not "undecided": it must not hold the alert forever');
  assert.match(h.sent[2]!.subject, /resolved/);
});

void test('monitor: with no heartbeat (unknown) an open bridge logged-out stays open', async () => {
  const h = await harness({ ...base(true), bridgeCondition: 'logged-out' });
  const m = h.monitor();
  await m.tick();
  h.advance(11 * 60_000);
  await m.tick();
  h.set({ ...base(true), loggedIn: 'unknown', bridgeCondition: 'unknown' });
  h.advance(60 * 60_000);
  await m.tick();
  assert.equal(h.sent.length, 2, 'unknown is neither a resolve nor a new alert');
});

// ── no witness: the CLI cannot be asked and the bridge says nothing about the session ──────────

void test('conditions: CLI unknown with an idle or starting bridge is "cannot tell", a warn', () => {
  for (const bridgeCondition of ['stopped', 'starting']) {
    const out = evaluateConditions(snap({ loggedIn: 'unknown', bridgeCondition }), 36 * H);
    assert.deepEqual(out.map((c) => c.key), ['login-unknown'], bridgeCondition);
    assert.notEqual(out[0]!.severity, 'urgent');
    assert.match(out[0]!.body, /lowscramble login/);
  }
});

void test('conditions: CLI unknown is no "cannot tell" when another witness speaks, or while blind', () => {
  // The server is accepting the session, or Scramble itself is down: nothing to add.
  for (const bridgeCondition of ['healthy', 'saturated', 'upstream-down']) {
    assert.deepEqual(evaluateConditions(snap({ loggedIn: 'unknown', bridgeCondition }), 36 * H), [], bridgeCondition);
  }
  // Their own alerts say it already.
  assert.deepEqual(evaluateConditions(snap({ loggedIn: 'unknown', bridgeCondition: 'unreachable' }), 36 * H).map((c) => c.key), ['bridge-dead']);
  assert.deepEqual(evaluateConditions(snap({ loggedIn: 'unknown', bridgeCondition: 'logged-out' }), 36 * H).map((c) => c.key), ['logged-out']);
  // A stale heartbeat (the central monitor's `blind`) proves nothing.
  assert.deepEqual(evaluateConditions(snap({ loggedIn: 'unknown', bridgeCondition: 'stopped', blind: true }), 36 * H), []);
});

void test('monitor: "cannot tell" waits two hours, mails once, resolves when the CLI answers again', async () => {
  const noWitness: BaseSnapshot = { ...base(true), loggedIn: 'unknown', bridgeCondition: 'stopped' };
  const h = await harness(noWitness);
  const m = h.monitor();
  await m.tick(); // welcome
  await soak(h, m, 115 * 60_000);
  assert.equal(h.sent.length, 1, 'inside the two-hour grace: nothing');
  await soak(h, m, 10 * 60_000);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1]!.subject, /cannot tell whether it is signed in/);
  await soak(h, m, 60 * 60_000);
  assert.equal(h.sent.length, 2, 'no repeat');

  h.set({ ...base(true), bridgeCondition: 'stopped' }); // the CLI answers: signed in
  h.advance(60_000);
  await m.tick();
  assert.equal(h.sent.length, 3);
  assert.match(h.sent[2]!.subject, /resolved/);
});

void test('monitor: an open "cannot tell" is not resolved by a bridge state that says nothing about the session', async () => {
  const noWitness: BaseSnapshot = { ...base(true), loggedIn: 'unknown', bridgeCondition: 'stopped' };
  const h = await harness(noWitness);
  const m = h.monitor();
  await m.tick(); // welcome
  await soak(h, m, 125 * 60_000);
  assert.equal(h.sent.length, 2, 'raised');
  for (const bridgeCondition of ['upstream-down', 'unreachable']) {
    h.set({ ...noWitness, bridgeCondition });
    h.advance(60_000);
    await m.tick();
    assert.ok(!h.sent.some((x) => /resolved.*cannot tell/.test(x.subject)), bridgeCondition);
  }
  h.set({ ...noWitness, bridgeCondition: 'healthy' }); // the server accepts the session: evidence
  h.advance(60_000);
  await m.tick();
  assert.match(h.sent.at(-1)!.subject, /resolved/);
});

void test('monitor: a run that lost its shadow copy opens a failure and is no success, snapshot id or not', async () => {
  const h = await harness({
    ...base(true),
    machines: [
      machine({
        lastRun: { ok: false, incomplete: true, errors: 4_000, snapshotId: 'snap1', finishedAt: iso(1 * H), message: 'shadow copy lost' },
      }),
    ],
  });
  const m = h.monitor();
  await soak(h, m, 1 * H);
  assert.ok(h.sent.some((mail) => /the last backup failed/.test(mail.subject) && mail.text.includes('shadow copy lost')));
  assert.ok(!h.sent.some((mail) => /restore points are missing/.test(mail.subject)));
});
