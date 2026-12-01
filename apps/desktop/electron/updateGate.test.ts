import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DaemonStatus } from '@lowscramble/ipc';
import {
  ABSENT_POLLS_TO_TRUST,
  WINDOW_IDLE_AFTER_SECONDS,
  busyWith,
  judgeGoodMoment,
  type DaemonLook,
  type GoodMomentFacts,
} from './updateGate.js';

/** A status with nothing running; each test adds exactly the one thing it is about. */
function idleStatus(): DaemonStatus {
  return {
    version: '0.4.1',
    health: 'healthy',
    host: 'testhost',
    platform: 'win32',
    loggedIn: true,
    bridge: { running: true },
    rclone: { running: true },
    vaults: [],
    issues: [],
  } as unknown as DaemonStatus;
}

/** `idleStatus()` with some fields replaced — typed loosely because the fixtures are partial. */
function statusWith(over: Record<string, unknown>): DaemonStatus {
  return { ...idleStatus(), ...over } as unknown as DaemonStatus;
}

const progress = { vaultId: 'v', pairId: 'p' };

function looking(status: DaemonStatus): DaemonLook {
  return { kind: 'status', status };
}

function facts(over: Partial<GoodMomentFacts> = {}): GoodMomentFacts {
  return {
    daemon: looking(idleStatus()),
    absentPolls: 0,
    windowVisible: false,
    systemIdleSeconds: 0,
    ...over,
  };
}

function reasonOf(verdict: ReturnType<typeof judgeGoodMoment>): string {
  return verdict.ok ? '' : verdict.reason;
}

describe('judgeGoodMoment — what is running', () => {
  it('says yes when nothing runs and no window is open', () => {
    assert.deepEqual(judgeGoodMoment(facts()), { ok: true });
  });

  it('waits while a vault folder pair is syncing', () => {
    const status = statusWith({ vaults: [{ name: 'Photos', folders: [{ progress }] }] });
    const verdict = judgeGoodMoment(facts({ daemon: looking(status) }));
    assert.equal(verdict.ok, false);
    assert.match(reasonOf(verdict), /Photos/);
  });

  it('waits while a direct SFTP pair is syncing', () => {
    const status = statusWith({ directTargets: [{ folders: [{ progress }] }] });
    assert.equal(judgeGoodMoment(facts({ daemon: looking(status) })).ok, false);
  });

  it('waits while a machine backup runs — a seed stopped now re-reads everything', () => {
    const status = statusWith({ machineBackups: [{ progress: {} }] });
    const verdict = judgeGoodMoment(facts({ daemon: looking(status) }));
    assert.equal(verdict.ok, false);
    assert.match(reasonOf(verdict), /machine backup/);
  });

  it('waits while a restore runs', () => {
    const status = statusWith({ machineBackups: [{ restore: {} }] });
    assert.equal(judgeGoodMoment(facts({ daemon: looking(status) })).ok, false);
  });

  it('does NOT wait for things that are not running: holds, parked pairs, decisions', () => {
    const status = statusWith({
      vaults: [{ name: 'Photos', folders: [{ hold: { kind: 'quota' }, lastSync: { ok: false } }] }],
      machineBackups: [{ hold: { kind: 'quota-unreadable' }, nextRunAt: Date.now() + 1000 }],
    });
    assert.deepEqual(judgeGoodMoment(facts({ daemon: looking(status) })), { ok: true });
  });

  it('tolerates an older daemon that omits directTargets and machineBackups', () => {
    // `idleStatus()` carries neither field — exactly what an older daemon over the tailnet sends.
    const status = idleStatus();
    assert.equal(status.directTargets, undefined);
    assert.equal(status.machineBackups, undefined);
    assert.deepEqual(judgeGoodMoment(facts({ daemon: looking(status) })), { ok: true });
  });
});

describe('judgeGoodMoment — the window', () => {
  it('waits while the window is open and the machine is in use', () => {
    assert.equal(judgeGoodMoment(facts({ windowVisible: true, systemIdleSeconds: 5 })).ok, false);
  });

  it('goes ahead with a window open once the machine has been idle long enough', () => {
    const verdict = judgeGoodMoment(
      facts({ windowVisible: true, systemIdleSeconds: WINDOW_IDLE_AFTER_SECONDS }),
    );
    assert.deepEqual(verdict, { ok: true });
  });

  it('still waits for a running transfer when the machine is idle', () => {
    const status = statusWith({ machineBackups: [{ progress: {} }] });
    assert.equal(
      judgeGoodMoment(
        facts({ daemon: looking(status), windowVisible: false, systemIdleSeconds: 99_999 }),
      ).ok,
      false,
    );
  });
});

describe('judgeGoodMoment — a daemon that does not report', () => {
  it('never takes a daemon that is listening but silent for an idle one, however long', () => {
    // Busy or wedged: the probe competes with transfers for one core. No count makes this "idle".
    for (const absentPolls of [0, 1, ABSENT_POLLS_TO_TRUST, 10_000]) {
      const verdict = judgeGoodMoment(facts({ daemon: { kind: 'silent' }, absentPolls }));
      assert.equal(verdict.ok, false, `absentPolls=${String(absentPolls)}`);
      assert.match(reasonOf(verdict), /not answering/);
    }
  });

  it('waits for a supervised daemon that has not come up yet…', () => {
    const verdict = judgeGoodMoment(
      facts({ daemon: { kind: 'absent', supervised: true }, absentPolls: 1 }),
    );
    assert.equal(verdict.ok, false);
    assert.match(reasonOf(verdict), /starting/);
  });

  it('…but not for ever: a daemon that stayed down that long is nothing to protect', () => {
    const verdict = judgeGoodMoment(
      facts({ daemon: { kind: 'absent', supervised: true }, absentPolls: ABSENT_POLLS_TO_TRUST }),
    );
    assert.deepEqual(verdict, { ok: true });
  });

  it('says yes at once when nothing is listening and nothing is supervised', () => {
    const verdict = judgeGoodMoment(
      facts({ daemon: { kind: 'absent', supervised: false }, absentPolls: 0 }),
    );
    assert.deepEqual(verdict, { ok: true });
  });

  it('says yes for a daemon this app does not own — a binary swap does not touch it', () => {
    assert.deepEqual(judgeGoodMoment(facts({ daemon: { kind: 'foreign' } })), { ok: true });
  });

  it('waits for a daemon that reports it is still starting', () => {
    const verdict = judgeGoodMoment(facts({ daemon: looking(statusWith({ health: 'starting' })) }));
    assert.equal(verdict.ok, false);
    assert.match(reasonOf(verdict), /starting/);
  });

  it('still respects the open window when there is no daemon', () => {
    assert.equal(
      judgeGoodMoment(
        facts({
          daemon: { kind: 'absent', supervised: false },
          windowVisible: true,
          systemIdleSeconds: 1,
        }),
      ).ok,
      false,
    );
  });
});

describe('busyWith', () => {
  it('names nothing for an idle status', () => {
    assert.equal(busyWith(idleStatus()), undefined);
  });
});
