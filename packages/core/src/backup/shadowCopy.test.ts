import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ResticBackupOutcome } from './ResticRunner.js';
import {
  SHADOW_COPY_LOST_MESSAGE,
  applyShadowCopyState,
  classifyShadowCopyEvents,
  countDoubtful,
  isDamagedSnapshot,
  lostShadowCopy,
  mayApplyRetention,
  retentionSkippedByShadowCopy,
  retentionWithDamaged,
  shadowCopyScript,
} from './shadowCopy.js';

// Workstation, 2026-12-27: the run started 20:25 and Windows dropped its shadow copy at 04:13.
const START = Date.parse('2026-12-27T19:25:00.000Z');
const END = Date.parse('2026-12-28T03:16:00.000Z');
const RUN = { startedAt: START, sourcePaths: ['C:/'] };
const COPY = '\\Device\\HarddiskVolumeShadowCopy7';

const log = (
  events: Array<{ id: number; strings?: string[] }>,
  oldest = '2026-12-01T08:00:00.0000000Z',
): string => JSON.stringify({ oldest, events: events.map((e) => ({ strings: [COPY, 'C:', 'C:'], ...e })) });

const stateOf = (...args: Parameters<typeof classifyShadowCopyEvents>): string =>
  classifyShadowCopyEvents(...args).state;

const OUTCOME: ResticBackupOutcome = {
  ok: true,
  incomplete: true,
  message: 'Restore point created.',
  snapshotId: 'snap1',
  errors: 4_000,
  exitCode: 3,
  signal: null,
  logTail: [],
};

describe('classifyShadowCopyEvents', () => {
  it('the incident of 2026-12-28 (24, then 35) is a lost shadow copy', () => {
    assert.equal(stateOf(log([{ id: 24 }, { id: 35 }]), RUN), 'lost');
  });

  it('every event that says the copies were aborted or deleted is a loss', () => {
    for (const id of [14, 15, 16, 20, 25, 27, 29, 32, 35, 36, 40, 59, 60, 96]) {
      assert.equal(stateOf(log([{ id }]), RUN), 'lost', String(id));
    }
  });

  it('a quiet log is intact', () => {
    assert.deepEqual(classifyShadowCopyEvents(log([]), RUN), { state: 'intact', eventIds: [] });
  });

  it('the shape real Windows returned for the incident (33, 33, 24, 35) is lost, and the ids are reported', () => {
    // As read on the machine: strings[0] is the copy's device, strings[1] the volume. The device
    // numbers are made up.
    const real =
      '{"oldest":"2026-12-01T08:00:00.0000000Z","events":[' +
      '{"id":33,"strings":["\\\\Device\\\\HarddiskVolumeShadowCopy11","C:"]},' +
      '{"id":33,"strings":["\\\\Device\\\\HarddiskVolumeShadowCopy12","C:"]},' +
      '{"id":24,"strings":["\\\\Device\\\\HarddiskVolumeShadowCopy13","C:"]},' +
      '{"id":35,"strings":["\\\\Device\\\\HarddiskVolumeShadowCopy13","C:"]}]}';
    assert.deepEqual(classifyShadowCopyEvents(real, RUN), { state: 'lost', eventIds: [33, 24, 35] });
    assert.equal(stateOf(real, { ...RUN, sourcePaths: ['D:/'] }), 'intact');
  });

  it('an id in no table is unknown, never intact, and is reported', () => {
    assert.deepEqual(classifyShadowCopyEvents(log([{ id: 8 }, { id: 777 }]), RUN), { state: 'unknown', eventIds: [8, 777] });
    assert.equal(stateOf(log([{ id: 777, strings: [COPY, 'D:'] }]), RUN), 'intact');
  });

  it('a warning alone, or "the oldest copy was deleted" (33), proves nothing either way', () => {
    for (const id of [13, 24, 33, 38, 58, 95]) {
      assert.equal(stateOf(log([{ id }]), RUN), 'unknown', String(id));
    }
    assert.equal(stateOf(log([{ id: 33 }, { id: 36 }]), RUN), 'lost');
  });

  it('only the volumes this run read count', () => {
    const onD = { id: 35, strings: [COPY, 'D:', 'C:'] }; // copies of D:, stored on C:
    assert.equal(stateOf(log([onD]), RUN), 'intact');
    assert.equal(stateOf(log([{ ...onD, id: 33 }]), RUN), 'intact');
    assert.equal(stateOf(log([onD]), { ...RUN, sourcePaths: ['C:/', 'd:/data'] }), 'lost');
    // A volume without a letter may be mounted in a folder of the source: not provably someone else's.
    assert.equal(stateOf(log([{ id: 35, strings: [COPY] }]), RUN), 'lost');
    // The copied volume comes first; the letter behind it is only where the copy was stored.
    for (const volume of ['\\\\?\\Volume{1b2c}', '\\Device\\HarddiskVolume5']) {
      assert.equal(stateOf(log([{ id: 35, strings: [COPY, volume, 'D:'] }]), RUN), 'lost', volume);
    }
    // A source without a letter cannot be told apart from any volume.
    assert.equal(stateOf(log([onD]), { ...RUN, sourcePaths: ['//server/share'] }), 'lost');
  });

  it('no usable answer is unknown, never intact', () => {
    for (const out of ['', 'not json', '{"error":true}', '{"events":[]}', '{"oldest":"2026-12-01T08:00:00Z"}', '{"oldest":"x","events":[]}']) {
      assert.equal(stateOf(out, RUN), 'unknown', out);
    }
    assert.equal(stateOf('{"oldest":"2026-12-01T08:00:00Z","events":[{"id":"35"}]}', RUN), 'unknown');
  });

  it('a log that no longer reaches back to the start of the run proves nothing', () => {
    assert.equal(stateOf(log([], '2026-12-28T01:00:00.0000000Z'), RUN), 'unknown');
    assert.equal(stateOf(log([{ id: 35 }], '2026-12-28T01:00:00.0000000Z'), RUN), 'lost');
  });

  it('survives PowerShell noise around the JSON line', () => {
    assert.equal(stateOf(`#< CLIXML\r\n${log([{ id: 35 }])}\r\n`, RUN), 'lost');
  });
});

describe('shadowCopyScript', () => {
  it('asks for the window of the run and carries nothing but the two timestamps', () => {
    const script = shadowCopyScript(START, END);
    assert.match(script, /@SystemTime>='2026-12-27T19:25:00\.000Z' and @SystemTime<='2026-12-28T03:16:00\.000Z'/);
    assert.match(script, /'volsnap'/);
    assert.throws(() => shadowCopyScript(Number.NaN, END));
  });
});

describe('applyShadowCopyState', () => {
  it('a lost shadow copy turns exit 3 into a failure that keeps its snapshot id', () => {
    const failed = applyShadowCopyState(OUTCOME, 'lost');
    assert.equal(failed.ok, false);
    assert.equal(failed.incomplete, true);
    assert.equal(failed.snapshotId, 'snap1');
    assert.equal(failed.message, SHADOW_COPY_LOST_MESSAGE);
    assert.match(failed.message, /shadow cop/);
    assert.match(failed.message, /[Oo]lder restore points are kept/);
    assert.match(failed.message, /more space/);
    assert.ok(failed.message.length <= 500, 'an alert mail cuts a longer one');
  });

  it('an intact or unknown one leaves the outcome as it was', () => {
    assert.deepEqual(applyShadowCopyState(OUTCOME, 'intact'), OUTCOME);
    assert.deepEqual(applyShadowCopyState(OUTCOME, 'unknown'), OUTCOME);
  });
});

describe('mayApplyRetention', () => {
  it('never after a lost shadow copy, nor after one nobody could check', () => {
    assert.equal(mayApplyRetention({ outcome: applyShadowCopyState(OUTCOME, 'lost'), shadowCopy: 'lost' }), false);
    assert.equal(mayApplyRetention({ outcome: OUTCOME, shadowCopy: 'unknown' }), false);
  });

  it('as before for everything else', () => {
    assert.equal(mayApplyRetention({ outcome: OUTCOME, shadowCopy: 'intact' }), true);
    assert.equal(mayApplyRetention({ outcome: OUTCOME, skippedMounts: ['/mnt/usb'], shadowCopy: 'intact' }), false);
    assert.equal(mayApplyRetention({ outcome: { ok: true }, shadowCopy: 'intact' }), false);
    assert.equal(mayApplyRetention({ outcome: { ok: false }, shadowCopy: 'intact' }), false);
  });
});

describe('damaged snapshots', () => {
  const LONG = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1b2';

  it('only a failed run that still has a snapshot lost its shadow copy', () => {
    assert.equal(lostShadowCopy({ ok: false, snapshotId: LONG }), true);
    assert.equal(lostShadowCopy({ ok: false }), false);
    assert.equal(lostShadowCopy({ ok: true, snapshotId: LONG }), false);
  });

  it('compares short and long ids both ways, and never by a stub', () => {
    assert.equal(isDamagedSnapshot(LONG, [LONG.slice(0, 8)]), true);
    assert.equal(isDamagedSnapshot(LONG.slice(0, 8), [LONG]), true);
    assert.equal(isDamagedSnapshot(LONG, [LONG]), true);
    assert.equal(isDamagedSnapshot(LONG, ['a1b2c3d5', 'a1b2', '']), false);
    assert.equal(isDamagedSnapshot(LONG, undefined), false);
  });

  it('retention gets one extra day and week per damaged snapshot, within the 3650 limit', () => {
    assert.deepEqual(retentionWithDamaged({ keepDaily: 3, keepWeekly: 2 }, 2), { keepDaily: 5, keepWeekly: 4 });
    assert.deepEqual(retentionWithDamaged({ keepDaily: 3, keepWeekly: 2 }, 0), { keepDaily: 3, keepWeekly: 2 });
    assert.deepEqual(retentionWithDamaged({ keepDaily: 3649, keepWeekly: 3650 }, 5), { keepDaily: 3650, keepWeekly: 3650 });
    // However many are remembered, never more than 50 extra.
    assert.deepEqual(retentionWithDamaged({ keepDaily: 3, keepWeekly: 2 }, 700), { keepDaily: 53, keepWeekly: 52 });
  });

  it('unverified snapshots count for retention like damaged ones; without a listing all remembered ids do', () => {
    const machine = { damagedSnapshots: ['a1b2c3d4'], unverifiedSnapshots: ['ffffffff', 'eeeeeeee'] };
    assert.equal(countDoubtful(machine, [LONG, 'ffffffff00', '1234567890']), 2);
    assert.equal(countDoubtful(machine, undefined), 3);
    assert.equal(countDoubtful({}, [LONG]), 0);
    assert.equal(countDoubtful({}, undefined), 0);
  });

  it('a pass skipped because of the shadow copy is on record, and not as a failure', () => {
    const at = '2026-12-28T03:16:00.000Z';
    for (const shadowCopy of ['lost', 'unknown'] as const) {
      const note = retentionSkippedByShadowCopy({ outcome: OUTCOME, shadowCopy }, at);
      assert.equal(note?.ok, true);
      assert.equal(note?.at, at);
      assert.match(note?.message ?? '', /shadow copy/);
      assert.doesNotMatch(note?.message ?? '', /fail|error/i);
    }
    // Retention ran, or would not have run anyway: nothing to note.
    assert.equal(retentionSkippedByShadowCopy({ outcome: OUTCOME, shadowCopy: 'intact' }, at), undefined);
    assert.equal(retentionSkippedByShadowCopy({ outcome: { ok: true }, shadowCopy: 'unknown' }, at), undefined);
    assert.equal(
      retentionSkippedByShadowCopy({ outcome: OUTCOME, skippedMounts: ['/mnt/usb'], shadowCopy: 'unknown' }, at),
      undefined,
    );
  });
});
