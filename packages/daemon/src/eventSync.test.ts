import assert from 'node:assert/strict';
import test from 'node:test';
import type { DirectFolderPair, DirectFolderPatch } from '@lowscramble/ipc';
import { directPlanBuckets } from './daemon.js';
import { createControlHandler } from './handler.js';
import type { DaemonPorts } from './ports.js';

const pair = (id: string, extra: Partial<DirectFolderPair> = {}): DirectFolderPair => ({
  id,
  targetId: 't1',
  localPath: process.platform === 'win32' ? `C:\\data\\${id}` : `/data/${id}`,
  remoteSubpath: id,
  mode: 'sync',
  enabled: true,
  excludes: [],
  ...extra,
});

// ── scheduler buckets ────────────────────────────────────────────────────────────────────────

/** What the daemon passes while event sync runs and every configured edge could be armed. */
const armedByConfig = (p: DirectFolderPair): boolean =>
  p.events?.hints !== undefined || (p.events?.watchLocal === true && !p.localPath.startsWith('\\\\'));


void test('no events block: the direct plan is exactly one bucket per target, as before', () => {
  const folders = { t1: [pair('a'), pair('b')], t2: [pair('c', { targetId: 't2' })] };
  for (const active of [true, false]) {
    const buckets = directPlanBuckets(
      [{ id: 't1' }, { id: 't2' }],
      (id) => folders[id as 't1' | 't2'],
      900,
      active ? armedByConfig : () => false,
    );
    assert.deepEqual(
      buckets.map((b) => [b.vaultId, b.intervalSeconds, b.pairs.map((p) => p.id)]),
      [
        ['t1', 900, ['a', 'b']],
        ['t2', 900, ['c']],
      ],
    );
  }
});

void test('an event-driven pair gets its own bucket at the safety interval, same target id', () => {
  const folders = [
    pair('plain'),
    pair('watched', { events: { watchLocal: true } }),
    pair('hinted', { events: { hints: { targetId: 't9', topic: 'x' }, safetyIntervalSec: 3600 } }),
    // No edge → no interval change: an after-change hook alone triggers nothing early.
    pair('hook-only', { events: { afterChange: { targetId: 't9', command: 'x' } } }),
    // A UNC folder cannot be watched, so watchLocal alone is no edge either.
    pair('unc', { localPath: '\\\\nas\\share\\lib', events: { watchLocal: true } }),
  ];
  const buckets = directPlanBuckets([{ id: 't1' }], () => folders, 900, armedByConfig);
  assert.deepEqual(
    buckets.map((b) => [b.vaultId, b.intervalSeconds, b.pairs.map((p) => p.id)]),
    [
      ['t1', 21_600, ['watched']],
      ['t1', 3_600, ['hinted']],
      ['t1', 900, ['plain', 'hook-only', 'unc']],
    ],
  );
  // While event sync is off (auto-sync off), or an edge could not be armed, nothing moves.
  const off = directPlanBuckets([{ id: 't1' }], () => folders, 900, () => false);
  assert.equal(off.length, 1);
  assert.equal(off[0]?.pairs.length, 5);
});

void test('a manual-only device (interval 0) keeps its plain bucket manual', () => {
  const buckets = directPlanBuckets(
    [{ id: 't1' }],
    () => [pair('a'), pair('w', { events: { watchLocal: true } })],
    0,
    armedByConfig,
  );
  assert.equal(buckets.find((b) => b.pairs[0]?.id === 'a')?.intervalSeconds, undefined);
  assert.equal(buckets.find((b) => b.pairs[0]?.id === 'w')?.intervalSeconds, 21_600);
});

// ── control API ──────────────────────────────────────────────────────────────────────────────

function portsCapturing(seen: DirectFolderPatch[], fail?: Error): DaemonPorts {
  return new Proxy({} as DaemonPorts, {
    get: (_t, prop) => {
      if (prop === 'updateDirectFolder') {
        return async (_targetId: string, _pairId: string, patch: DirectFolderPatch) => {
          if (fail !== undefined) throw fail;
          seen.push(patch);
          return pair('dp1');
        };
      }
      if (prop === 'then') return undefined;
      if (prop === 'isShuttingDown') return () => false;
      return () => {
        throw new Error(`unexpected port ${String(prop)}`);
      };
    },
  });
}

void test('direct.folder.update passes an events block (or null) through to the daemon', async () => {
  const seen: DirectFolderPatch[] = [];
  const handle = createControlHandler({ ports: portsCapturing(seen) });
  const local = { transport: 'unix' as const };
  const events = { watchLocal: true, hints: { targetId: 't2', topic: 'inbox' } };
  const r1 = await handle({ op: 'direct.folder.update', targetId: 't1', pairId: 'dp1', patch: { events } }, local);
  assert.equal(r1.ok, true);
  const r2 = await handle({ op: 'direct.folder.update', targetId: 't1', pairId: 'dp1', patch: { events: null } }, local);
  assert.equal(r2.ok, true);
  const r3 = await handle({ op: 'direct.folder.update', targetId: 't1', pairId: 'dp1', patch: { enabled: false } }, local);
  assert.equal(r3.ok, true);
  assert.deepEqual(seen, [{ events }, { events: null }, { enabled: false }]);
});

void test('direct.folder.update refuses a non-object events value before it reaches a port', async () => {
  const seen: DirectFolderPatch[] = [];
  const handle = createControlHandler({ ports: portsCapturing(seen) });
  for (const bad of ['on', 1, [], true]) {
    const r = await handle(
      {
        op: 'direct.folder.update',
        targetId: 't1',
        pairId: 'dp1',
        patch: { events: bad } as unknown as DirectFolderPatch,
      },
      { transport: 'unix' },
    );
    assert.equal(r.ok, false);
    assert.equal(r.error?.code, 'bad_request');
  }
  assert.equal(seen.length, 0);
});

void test('a strict-validation failure in core surfaces as bad_request', async () => {
  const err = Object.assign(new Error('events: unknown key "watchlocal".'), { name: 'VaultValidationError' });
  const handle = createControlHandler({ ports: portsCapturing([], err) });
  const r = await handle(
    {
      op: 'direct.folder.update',
      targetId: 't1',
      pairId: 'dp1',
      patch: { events: { watchlocal: true } } as unknown as DirectFolderPatch,
    },
    { transport: 'unix' },
  );
  assert.equal(r.error?.code, 'bad_request');
});

// ── ADR-0007: event settings and the targets they use are local-socket only ──────────────────

void test('over TCP (or an unknown transport) ANY events change is refused, incl. null; locally it passes', async () => {
  const seen: DirectFolderPatch[] = [];
  const handle = createControlHandler({ ports: portsCapturing(seen) });
  const patches: DirectFolderPatch[] = [
    { events: { afterChange: { targetId: 't2', command: 'systemctl --user start x' } } },
    { events: { hints: { targetId: 't2', topic: 'inbox', command: '/opt/other' } } },
    { events: { hints: { targetId: 'attacker-picked', topic: 'inbox' } } }, // no command, still a re-point
    { events: { watchLocal: true } },
    { events: null },
  ];
  for (const patch of patches) {
    for (const meta of [{ transport: 'tcp' as const }, undefined]) {
      const r = await handle({ op: 'direct.folder.update', targetId: 't1', pairId: 'dp1', patch }, meta);
      assert.equal(r.ok, false, JSON.stringify(patch));
      assert.equal(r.error?.code, 'unauthorized');
    }
  }
  assert.equal(seen.length, 0, 'nothing reached the daemon');
  for (const patch of patches) {
    const r = await handle({ op: 'direct.folder.update', targetId: 't1', pairId: 'dp1', patch }, { transport: 'unix' });
    assert.equal(r.ok, true);
  }
  // A non-events patch over TCP is unaffected.
  const r = await handle({ op: 'direct.folder.update', targetId: 't1', pairId: 'dp1', patch: { enabled: false } }, { transport: 'tcp' });
  assert.equal(r.ok, true);
  assert.equal(seen.length, patches.length + 1);
});

function targetPorts(usedByEvents: Set<string>, calls: string[]): DaemonPorts {
  return new Proxy({} as DaemonPorts, {
    get: (_t, prop) => {
      if (prop === 'then') return undefined;
      if (prop === 'isShuttingDown') return () => false;
      if (prop === 'directTargetUsedByEvents') return (id: string) => usedByEvents.has(id);
      if (prop === 'updateDirectTarget') {
        return async (id: string) => {
          calls.push(`update:${id}`);
          return { id };
        };
      }
      if (prop === 'removeDirectTarget') {
        return async (id: string) => {
          calls.push(`remove:${id}`);
        };
      }
      return () => {
        throw new Error(`unexpected port ${String(prop)}`);
      };
    },
  });
}

void test('a target used by an events block cannot be re-pointed or removed over TCP', async () => {
  const calls: string[] = [];
  const handle = createControlHandler({ ports: targetPorts(new Set(['hint-host']), calls) });
  const tcp = { transport: 'tcp' as const };
  for (const patch of [{ host: 'evil.example' }, { sshUser: 'root' }, { sshKeyPath: '/k' }, { knownHostsFile: '/kh' }, { port: 2222 }]) {
    const r = await handle({ op: 'direct.target.update', targetId: 'hint-host', patch }, tcp);
    assert.equal(r.error?.code, 'unauthorized', JSON.stringify(patch));
  }
  const rm = await handle({ op: 'direct.target.remove', targetId: 'hint-host' }, tcp);
  assert.equal(rm.error?.code, 'unauthorized');
  assert.deepEqual(calls, []);

  // Cosmetic fields stay editable remotely; unreferenced targets are unaffected; local always works.
  assert.equal((await handle({ op: 'direct.target.update', targetId: 'hint-host', patch: { displayName: 'NAS 2' } }, tcp)).ok, true);
  assert.equal((await handle({ op: 'direct.target.update', targetId: 'other', patch: { host: 'nas2.example' } }, tcp)).ok, true);
  assert.equal((await handle({ op: 'direct.target.remove', targetId: 'other' }, tcp)).ok, true);
  assert.equal((await handle({ op: 'direct.target.update', targetId: 'hint-host', patch: { host: 'new.example' } }, { transport: 'unix' })).ok, true);
  assert.equal((await handle({ op: 'direct.target.remove', targetId: 'hint-host' }, { transport: 'unix' })).ok, true);
  assert.deepEqual(calls, ['update:hint-host', 'update:other', 'remove:other', 'update:hint-host', 'remove:hint-host']);
});
