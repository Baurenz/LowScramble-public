import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DaemonStatus, MachineBackupStatus } from '@lowscramble/ipc';
import {
  deviceVerdict,
  fleetSummary,
  folderSyncCounts,
  healthOf,
  weakestMachine,
  type DeviceProbe,
  type DeviceVerdict,
} from './fleetHealth';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const hoursAgo = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();

/** Only the fields `fleetHealth` reads — the rest of the wire type is irrelevant to these rules. */
function machine(over: Partial<MachineBackupStatus> & { newestHoursAgo?: number } = {}): MachineBackupStatus {
  const { newestHoursAgo, ...rest } = over;
  return {
    id: 'm1',
    displayName: 'WORKSTATION',
    protection: 'protected',
    ...(newestHoursAgo !== undefined ? { latestRestorePoint: { at: hoursAgo(newestHoursAgo) } } : {}),
    ...rest,
  } as unknown as MachineBackupStatus;
}

function status(over: Record<string, unknown> = {}): DaemonStatus {
  return { health: 'ready', version: '0.4.0', vaults: [], directTargets: [], machineBackups: [], ...over } as unknown as DaemonStatus;
}

const ok = (s: DaemonStatus): DeviceProbe => ({ kind: 'ok', status: s });

describe('healthOf', () => {
  it('is red when nothing has ever finished, even with a run in flight', () => {
    const h = healthOf(machine({ protection: 'none', progress: {} as never }), NOW);
    assert.equal(h.tone, 'error');
    assert.match(h.detail, /Still taking the first one/);
  });

  it('says a backup is running beside an old restore point instead of calling the daemon dead', () => {
    const h = healthOf(machine({ newestHoursAgo: 24 * 5, progress: {} as never }), NOW);
    assert.equal(h.tone, 'warn');
    assert.match(h.detail, /A backup is running now/);
  });

  it('goes red past a week, with a different headline when something is running', () => {
    assert.equal(healthOf(machine({ newestHoursAgo: 24 * 9 }), NOW).headline, 'Backup has stopped');
    assert.equal(healthOf(machine({ newestHoursAgo: 24 * 9, progress: {} as never }), NOW).headline, 'Long overdue');
  });

  it('is green only for a fresh restore point with no hold', () => {
    assert.equal(healthOf(machine({ newestHoursAgo: 3 }), NOW).tone, 'ok');
    assert.equal(healthOf(machine({ newestHoursAgo: 3, hold: { kind: 'paused' } as never }), NOW).tone, 'warn');
    assert.equal(healthOf(machine({ newestHoursAgo: 3, hold: { kind: 'error', message: 'boom' } as never }), NOW).tone, 'error');
  });
});

describe('healthOf, unplugged disk', () => {
  it('is an amber warning naming the missing mount, never red', () => {
    const h = healthOf(machine({ newestHoursAgo: 3, lastRun: { ok: true, skippedMounts: ['/mnt/usb'] } as never }), NOW);
    assert.equal(h.tone, 'warn');
    assert.equal(h.headline, 'Partly backed up');
    assert.match(h.detail, /\/mnt\/usb/);
    assert.match(h.detail, /NOT in the newest restore point/);
  });

  it('stays green when no mount was skipped', () => {
    assert.equal(healthOf(machine({ newestHoursAgo: 3, lastRun: { ok: true } as never }), NOW).tone, 'ok');
  });
});

describe('weakestMachine', () => {
  it('picks the worse tone', () => {
    const fine = machine({ id: 'a', displayName: 'A', newestHoursAgo: 2 });
    const late = machine({ id: 'b', displayName: 'B', newestHoursAgo: 60 });
    assert.equal(weakestMachine([fine, late], NOW)?.machine.id, 'b');
    assert.equal(weakestMachine([late, fine], NOW)?.machine.id, 'b');
  });

  it('breaks a tie towards the machine whose newest restore point is OLDEST', () => {
    const a = machine({ id: 'a', displayName: 'A', newestHoursAgo: 7 });
    const b = machine({ id: 'b', displayName: 'B', newestHoursAgo: 11 });
    assert.equal(weakestMachine([a, b], NOW)?.machine.id, 'b');
    assert.equal(weakestMachine([b, a], NOW)?.machine.id, 'b');
  });

  it('ranks an unknown age as the weakest of its tone', () => {
    const known = machine({ id: 'a', displayName: 'A', newestHoursAgo: 7 });
    const unknown = machine({ id: 'b', displayName: 'B' });
    assert.equal(weakestMachine([known, unknown], NOW)?.machine.id, 'b');
    assert.equal(weakestMachine([unknown, known], NOW)?.machine.id, 'b');
  });
});

describe('folderSyncCounts', () => {
  const pair = (over: Record<string, unknown>): Record<string, unknown> => ({ pairId: 'p', enabled: true, ...over });

  it('counts a failed cloud and SSH folder, but never a deliberate stop or a declined run', () => {
    const s = status({
      vaults: [
        {
          id: 'v',
          totalConflicts: 0,
          folders: [
            pair({ pairId: 'failed', lastSync: { at: 'x', ok: false, summary: 's' } }),
            pair({ pairId: 'stopped', lastSync: { at: 'x', ok: false, summary: 's', cancelled: true } }),
            pair({ pairId: 'declined', lastSync: { at: 'x', ok: false, summary: 's' }, hold: { kind: 'needs-decision' } }),
            pair({ pairId: 'fine', lastSync: { at: 'x', ok: true, summary: 's' } }),
            pair({ pairId: 'off', enabled: false, lastSync: { at: 'x', ok: false, summary: 's' } }),
          ],
        },
      ],
      directTargets: [
        {
          id: 't',
          folders: [
            pair({ pairId: 'nas', lastSync: { at: 'x', ok: false, summary: 's' } }),
            pair({ pairId: 'nas-stopped', lastSync: { at: 'x', ok: false, summary: 's', cancelled: true } }),
          ],
        },
      ],
    });
    const counts = folderSyncCounts(s);
    assert.equal(counts.failed, 2); // 'failed' + 'nas'
    assert.equal(counts.pairs, 6); // everything enabled, failed or not
  });
});

describe('deviceVerdict', () => {
  it('never turns a missing answer into red or green', () => {
    assert.equal(deviceVerdict({ kind: 'loading' }, NOW).source, 'checking');
    assert.equal(deviceVerdict({ kind: 'unreachable', message: 'x' }, NOW).tone, 'offline');
    assert.equal(deviceVerdict({ kind: 'needs-token' }, NOW).tone, 'offline');
  });

  it('a stale restore point outranks a failed folder sync', () => {
    const s = status({
      machineBackups: [machine({ newestHoursAgo: 24 * 9 })],
      vaults: [{ id: 'v', totalConflicts: 0, folders: [{ pairId: 'p', enabled: true, lastSync: { at: 'x', ok: false, summary: 's' } }] }],
    });
    const v = deviceVerdict(ok(s), NOW);
    assert.equal(v.tone, 'error');
    assert.equal(v.source, 'machine');
  });

  it('says "Backups are fine" when a folder failure wins and the restore points are green', () => {
    const s = status({
      machineBackups: [machine({ newestHoursAgo: 2 })],
      directTargets: [{ id: 't', folders: [{ pairId: 'p', enabled: true, lastSync: { at: 'x', ok: false, summary: 's' } }] }],
    });
    const v = deviceVerdict(ok(s), NOW);
    assert.equal(v.source, 'folders');
    assert.equal(v.tone, 'warn');
    assert.match(v.detail, /Backups are fine\.$/);
  });

  it('a device with nothing configured is neutral, not green', () => {
    const v = deviceVerdict(ok(status()), NOW);
    assert.equal(v.tone, 'offline');
    assert.equal(v.source, 'none');
  });

  it('a healthy machine backup is green', () => {
    const v = deviceVerdict(ok(status({ machineBackups: [machine({ newestHoursAgo: 2 })] })), NOW);
    assert.equal(v.tone, 'ok');
  });
});

describe('fleetSummary', () => {
  const v = (tone: DeviceVerdict['tone'], source: DeviceVerdict['source'], headline = 'h'): DeviceVerdict => ({
    tone,
    source,
    headline,
    detail: 'd',
  });

  it('is green only when every device is green', () => {
    const s = fleetSummary([v('ok', 'machine'), v('ok', 'machine')]);
    assert.equal(s.tone, 'ok');
    assert.equal(s.headline, 'Everything is backed up');
  });

  it('does NOT say everything is backed up beside a device with no machine backup', () => {
    const s = fleetSummary([v('ok', 'machine'), v('offline', 'none')]);
    assert.notEqual(s.tone, 'ok');
    assert.equal(s.uncovered, 1);
    assert.doesNotMatch(s.headline, /Everything is backed up/);
  });

  it('does NOT say everything is backed up while a device is still starting', () => {
    const s = fleetSummary([v('ok', 'machine'), v('sync', 'device')]);
    assert.notEqual(s.tone, 'ok');
  });

  it('a device that could not be asked is "could not be checked", not green and not red', () => {
    const s = fleetSummary([v('ok', 'machine'), v('offline', 'unreachable')]);
    assert.equal(s.tone, 'warn');
    assert.equal(s.unreachable, 1);
  });

  it('a real problem wins over everything else, red over amber', () => {
    const s = fleetSummary([v('warn', 'folders'), v('error', 'machine'), v('offline', 'unreachable')]);
    assert.equal(s.tone, 'error');
    assert.equal(s.attention, 2);
  });

  it('reports "checking" while answers are still arriving', () => {
    const s = fleetSummary([v('ok', 'machine'), v('sync', 'checking')]);
    assert.equal(s.tone, 'sync');
    assert.equal(s.checking, 1);
  });
});
