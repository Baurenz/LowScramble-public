import assert from 'node:assert/strict';
import test from 'node:test';
import type { DirectTarget, FolderPair, Vault } from '@lowscramble/core';
import type {
  ControlOp,
  ControlRequest,
  ControlResponse,
  DaemonStatus,
  DeviceSettingsPatch,
  DirectFolderPairInfo,
  MachineBackupInfo,
  MachineBackupPatch,
  MachineBackupStatus,
  NetworkGateInfo,
  VaultCreateInput,
} from '@lowscramble/ipc';
import { CONTROL_OPS, createControlHandler } from './handler.js';
import type { DaemonPorts } from './ports.js';
import type { LogFields } from './logging.js';

// ── fixtures ─────────────────────────────────────────────────────────────────

const VAULT: Vault = {
  id: 'v1',
  name: 'Photos',
  scrambleRemotePath: 'vaults/photos',
  cryptKeyRef: 'vault:v1:crypt',
  defaultMode: 'sync',
  encryption: 'passphrase',
  crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
  folders: [],
  schedule: {},
  createdAt: '2026-07-22T10:00:00.000Z',
  updatedAt: '2026-07-22T10:00:00.000Z',
};

const PAIR: FolderPair = {
  id: 'p1',
  localPath: '/data/photos',
  remoteSubpath: 'photos',
  mode: 'sync',
  enabled: true,
  excludes: [],
};

const DIRECT_TARGET: DirectTarget = {
  id: 't1',
  displayName: 'homeserver',
  host: '100.80.0.42',
  sshUser: 'sam',
  sshKeyPath: '/home/test/.ssh/id_rsa',
  defaultRemoteBasePath: '',
  createdAt: '2026-08-15T10:00:00.000Z',
  updatedAt: '2026-08-15T10:00:00.000Z',
};

const DIRECT_PAIR: DirectFolderPairInfo = {
  id: 'dp1',
  targetId: 't1',
  localPath: '/data/dj',
  remoteSubpath: 'dj-library',
  mode: 'backup',
  enabled: true,
  excludes: [],
};

const MACHINE_INFO: MachineBackupInfo = {
  id: 'm1',
  displayName: 'Workstation (Windows)',
  os: 'windows',
  repoPath: 'machine-backups/workstation-windows',
  sourcePaths: ['C:/'],
  excludes: [],
  enabled: true,
  dailyBudgetBytes: 68 * 1024 ** 3,
  reserveBytes: 2 * 1024 ** 3,
  retention: { keepDaily: 3, keepWeekly: 2 },
  executor: { kind: 'self' },
  createdAt: '2026-08-16T10:00:00.000Z',
  updatedAt: '2026-08-16T10:00:00.000Z',
};

const MACHINE_STATUS: MachineBackupStatus = {
  ...MACHINE_INFO,
  executedBy: 'testhost',
  protection: 'none',
};

const STATUS: DaemonStatus = {
  version: '0.0.0',
  health: 'ready',
  host: 'testhost',
  platform: 'linux',
  loggedIn: true,
  bridge: { running: true, url: 'http://127.0.0.1:1900/', healthy: true, restarts: 0 },
  rclone: { running: true },
  vaults: [],
  issues: [],
};

const NETWORK_INFO: NetworkGateInfo = {
  cost: { kind: 'unmetered', source: 'windows-cost', detail: 'ok', observedAt: 0 },
  needsDecision: false,
};

function fakePorts(overrides: Partial<DaemonPorts> = {}): DaemonPorts {
  const base: DaemonPorts = {
    status: async () => STATUS,
    login: async () => ({ needsVerification: false }),
    loginVerify: async () => undefined,
    logout: async () => undefined,
    listVaults: () => [VAULT],
    createVault: async () => VAULT,
    updateVault: async () => VAULT,
    deleteVault: async () => undefined,
    unlockVault: async () => 'unlocked',
    lockVault: async () => 'locked',
    addFolder: async () => PAIR,
    updateFolder: async () => PAIR,
    removeFolder: async () => undefined,
    syncNow: async () => ['job-1'],
    cancelSync: async () => ['job-1'],
    resync: async () => 'job-2',
    decideQuotaPlan: async () => ({ accepted: true as const }),
    stopStaging: async () => undefined,
    listDirectTargets: async () => [{ ...DIRECT_TARGET, folders: [] }],
    createDirectTarget: async () => DIRECT_TARGET,
    updateDirectTarget: async () => DIRECT_TARGET,
    removeDirectTarget: async () => undefined,
    directTargetUsedByEvents: () => false,
    addDirectFolder: async () => DIRECT_PAIR,
    updateDirectFolder: async () => DIRECT_PAIR,
    removeDirectFolder: async () => undefined,
    directSyncNow: async () => ['job-3'],
    directCancelSync: async () => ['job-3'],
    directResync: async () => 'job-4',
    listMachineBackups: async () => [MACHINE_STATUS],
    createMachineBackup: async () => MACHINE_INFO,
    updateMachineBackup: async () => MACHINE_INFO,
    recordMachineProof: async () => ({ state: 'fresh', tier: 'restored' }),
    removeMachineBackup: async () => undefined,
    runMachineBackup: async () => 'run-1',
    cancelMachineBackup: async () => true,
    networkStatus: async () => NETWORK_INFO,
    networkDecide: async () => NETWORK_INFO,
    listRestorePoints: async () => [],
    browseRestorePoint: async () => ({
      machineId: 'm1',
      snapshotId: 'abcdef12',
      path: '/',
      displayPath: '/',
      entries: [],
    }),
    restoreFromBackup: async () => ({ restoreId: 'r1', dryRun: false, target: '/tmp/restore' }),
    cancelRestore: async () => true,
    listConflicts: () => [],
    resolveConflict: async () => undefined,
    getSettings: () => ({ device: {}, global: {} }),
    patchSettings: async () => ({ ok: true }) as const,
    listDirectory: async (path) => ({ path, entries: [] }),
    listRoots: async () => [],
    listActivity: () => [],
    restartBridge: async () => ({ running: true, url: 'http://127.0.0.1:1900/', healthy: true, restarts: 0 }),
    requestGracefulShutdown: () => ({ accepted: true }),
    isShuttingDown: () => false,
    runSpeedTest: async () => ({ at: '2026-07-26T00:00:00.000Z', probeBytes: 1024, samples: [] }),
  };
  return { ...base, ...overrides };
}

/**
 * One valid request per op. Typed as a total `Record<ControlOp, …>`, so adding an op to the
 * contract fails to compile here until it is covered.
 */
const REQUESTS: Record<ControlOp, ControlRequest> = {
  status: { op: 'status' },
  login: { op: 'login', email: 'someone@example.org', password: 'hunter2-hunter2' },
  'login.verify': { op: 'login.verify', code: '123456' },
  logout: { op: 'logout' },
  'vault.list': { op: 'vault.list' },
  'vault.create': {
    op: 'vault.create',
    input: { name: 'Photos', defaultMode: 'sync', passphrase: 'correct horse battery staple' },
  },
  'vault.update': { op: 'vault.update', vaultId: 'v1', patch: { name: 'Photos 2' } },
  'vault.delete': { op: 'vault.delete', vaultId: 'v1', deleteRemote: false },
  'vault.unlock': { op: 'vault.unlock', vaultId: 'v1', passphrase: 'correct horse battery staple' },
  'vault.lock': { op: 'vault.lock', vaultId: 'v1' },
  'folder.add': { op: 'folder.add', input: { vaultId: 'v1', localPath: '/data/photos' } },
  'folder.update': { op: 'folder.update', vaultId: 'v1', pairId: 'p1', patch: { enabled: false } },
  'folder.remove': { op: 'folder.remove', vaultId: 'v1', pairId: 'p1' },
  'sync.now': { op: 'sync.now', vaultId: 'v1' },
  'sync.cancel': { op: 'sync.cancel', vaultId: 'v1' },
  'sync.resync': { op: 'sync.resync', vaultId: 'v1', pairId: 'p1' },
  'sync.decide': { op: 'sync.decide', vaultId: 'v1', pairId: 'p1', choice: 'dismiss' },
  'sync.unstage': { op: 'sync.unstage', vaultId: 'v1', pairId: 'p1' },
  'direct.target.list': { op: 'direct.target.list' },
  'direct.target.create': {
    op: 'direct.target.create',
    input: { displayName: 'homeserver', host: '100.80.0.42', sshUser: 'sam', sshKeyPath: '/home/test/.ssh/id_rsa' },
  },
  'direct.target.update': { op: 'direct.target.update', targetId: 't1', patch: { displayName: 'homeserver 2' } },
  'direct.target.remove': { op: 'direct.target.remove', targetId: 't1' },
  'direct.folder.add': { op: 'direct.folder.add', input: { targetId: 't1', localPath: '/data/dj' } },
  'direct.folder.update': { op: 'direct.folder.update', targetId: 't1', pairId: 'dp1', patch: { enabled: false } },
  'direct.folder.remove': { op: 'direct.folder.remove', targetId: 't1', pairId: 'dp1' },
  'direct.sync.now': { op: 'direct.sync.now', targetId: 't1' },
  'direct.sync.cancel': { op: 'direct.sync.cancel', targetId: 't1' },
  'direct.sync.resync': { op: 'direct.sync.resync', targetId: 't1', pairId: 'dp1' },
  'backup.list': { op: 'backup.list' },
  'backup.create': {
    op: 'backup.create',
    input: { displayName: 'Workstation (Windows)', os: 'windows', sourcePaths: ['C:/'] },
  },
  'backup.update': { op: 'backup.update', machineId: 'm1', patch: { enabled: false } },
  'backup.proof': {
    op: 'backup.proof',
    machineId: 'm1',
    proof: { tier: 'restored', ok: true, snapshotId: 'a1b2c3d4e5f60718', message: 'ok' },
  },
  'backup.remove': { op: 'backup.remove', machineId: 'm1' },
  'backup.now': { op: 'backup.now', machineId: 'm1' },
  'backup.cancel': { op: 'backup.cancel', machineId: 'm1' },
  'network.status': { op: 'network.status' },
  'network.decide': { op: 'network.decide', choice: 'wait' },
  'backup.restorePoints': { op: 'backup.restorePoints', machineId: 'm1' },
  'backup.browse': { op: 'backup.browse', machineId: 'm1', snapshotId: 'abcdef12' },
  'backup.restore': {
    op: 'backup.restore',
    machineId: 'm1',
    snapshotId: 'abcdef12',
    target: process.platform === 'win32' ? 'C:\\restore' : '/tmp/restore',
  },
  'backup.restore.cancel': { op: 'backup.restore.cancel', machineId: 'm1' },
  'conflict.list': { op: 'conflict.list' },
  'conflict.resolve': { op: 'conflict.resolve', vaultId: 'v1', pairId: 'p1', path: 'a.txt', keep: 'local' },
  'settings.get': { op: 'settings.get' },
  'settings.set': { op: 'settings.set', patch: { autoSyncEnabled: true } },
  'fs.list': { op: 'fs.list', path: '/tmp' },
  'fs.roots': { op: 'fs.roots' },
  'activity.list': { op: 'activity.list' },
  'bridge.restart': { op: 'bridge.restart' },
  'daemon.shutdown': { op: 'daemon.shutdown' },
  'diag.speedtest': { op: 'diag.speedtest' },
};

// ── op coverage ──────────────────────────────────────────────────────────────

void test('every ControlRequest op is handled', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  for (const op of CONTROL_OPS) {
    const response = await handle(REQUESTS[op]);
    assert.equal(response.ok, true, `${op} was rejected: ${JSON.stringify(response.error)}`);
    assert.notEqual(response.error?.code, 'unsupported', `${op} is not implemented`);
    assert.ok(response.data !== undefined, `${op} returned no data`);
  }
});

void test('the fixture table covers exactly the ops the contract declares', () => {
  assert.deepEqual([...CONTROL_OPS].sort(), Object.keys(REQUESTS).sort());
});

void test('an unknown op is a bad_request, not a crash', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  const response = await handle({ op: 'vault.destroy-everything' } as unknown as ControlRequest);
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'bad_request');
});

void test('op-specific results match the contract shapes', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  const jobs = (await handle({ op: 'sync.now', vaultId: 'v1' })) as ControlResponse<{ jobIds: string[] }>;
  assert.deepEqual(jobs.data?.jobIds, ['job-1']);
  const unlock = (await handle({ op: 'vault.unlock', vaultId: 'v1', passphrase: 'x' })) as ControlResponse<{
    state: string;
  }>;
  assert.equal(unlock.data?.state, 'unlocked');
  const resync = (await handle({ op: 'sync.resync', vaultId: 'v1', pairId: 'p1' })) as ControlResponse<{
    jobId: string;
  }>;
  assert.equal(resync.data?.jobId, 'job-2');
});

// ── error mapping ────────────────────────────────────────────────────────────

function named(name: string, message = 'boom', extra: Record<string, unknown> = {}): Error {
  const err = Object.assign(new Error(message), extra);
  err.name = name;
  return err;
}

void test('core errors map onto the documented control error codes', async () => {
  const cases: [Error, string][] = [
    [named('VaultNotFoundError'), 'not_found'],
    [named('FolderPairNotFoundError'), 'not_found'],
    [named('ConflictNotFoundError'), 'not_found'],
    [named('VaultValidationError'), 'bad_request'],
    [named('VaultLockedError'), 'locked'],
    [named('VaultKeyMissingError'), 'locked'],
    [named('SecretStoreLockedError'), 'locked'],
    [named('WrongPassphraseError'), 'unauthorized'],
    [named('ConflictResolveError'), 'conflict'],
    [named('BridgePasswordMissingError'), 'bridge_down'],
    [named('RcError'), 'rclone_failed'],
    [named('SyncEngineError', 'no baseline', { failure: 'needs-resync' }), 'needs_resync'],
    [named('SyncEngineError', 'locked', { failure: 'precondition' }), 'bad_request'],
    [named('SyncEngineError', 'abort', { failure: 'safety-abort' }), 'rclone_failed'],
  ];
  for (const [error, code] of cases) {
    const handle = createControlHandler({
      ports: fakePorts({
        listVaults: () => {
          throw error;
        },
      }),
    });
    const response = await handle({ op: 'vault.list' });
    assert.equal(response.ok, false, `${error.name} should have failed`);
    assert.equal(response.error?.code, code, `${error.name} → ${String(response.error?.code)}`);
  }
});

void test('an unrecognised error never leaks its message, only a reference', async () => {
  const lines: { message: string; fields?: LogFields }[] = [];
  const spy = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message: string, fields?: LogFields) => lines.push({ message, ...(fields ? { fields } : {}) }),
    addSecret: () => undefined,
  };
  const handle = createControlHandler({
    ports: fakePorts({
      listVaults: () => {
        throw new Error('ENOENT: /home/sam/.config/scramblesync/keystore.enc is unreadable');
      },
    }),
    logger: spy,
  });
  const response = await handle({ op: 'vault.list' });
  assert.equal(response.error?.code, 'internal');
  assert.match(response.error?.message ?? '', /^internal daemon error \(ref [0-9a-f]{8}\)$/);
  assert.ok(!(response.error?.message ?? '').includes('keystore.enc'));
  // The operator still gets the detail — in the log, not on the wire.
  assert.equal(lines.length, 1);
  assert.match(JSON.stringify(lines[0]), /keystore\.enc/);
});

void test('an errno error does not echo the path it failed on', async () => {
  const err = Object.assign(new Error("ENOENT: no such file or directory, open '/home/sam/secret'"), {
    code: 'ENOENT',
  });
  const handle = createControlHandler({
    ports: fakePorts({
      listVaults: () => {
        throw err;
      },
    }),
  });
  const response = await handle({ op: 'vault.list' });
  assert.equal(response.error?.code, 'not_found');
  assert.ok(!(response.error?.message ?? '').includes('/home/sam/secret'));
});

// ── validation ───────────────────────────────────────────────────────────────

void test('malformed fields are rejected before they reach a port', async () => {
  let touched = false;
  const handle = createControlHandler({
    ports: fakePorts({
      unlockVault: async () => {
        touched = true;
        return 'unlocked';
      },
      listDirectory: async (path) => {
        touched = true;
        return { path, entries: [] };
      },
      updateFolder: async () => {
        touched = true;
        return PAIR;
      },
    }),
  });

  const bad: ControlRequest[] = [
    { op: 'vault.unlock', vaultId: '', passphrase: 'x' },
    { op: 'vault.unlock', vaultId: 'v1', passphrase: '' },
    { op: 'vault.unlock', vaultId: 42 as unknown as string, passphrase: 'x' },
    { op: 'fs.list', path: '/tmp/a\u0000b' },
    { op: 'fs.list', path: 123 as unknown as string },
    { op: 'folder.update', vaultId: 'v1', pairId: 'p1', patch: { mode: 'mirror' as never } },
    { op: 'folder.update', vaultId: 'v1', pairId: 'p1', patch: 'nope' as never },
    { op: 'conflict.resolve', vaultId: 'v1', pairId: 'p1', path: 'a', keep: 'newest' as never },
    { op: 'vault.delete', vaultId: 'v1', deleteRemote: 'yes' as unknown as boolean },
  ];
  for (const request of bad) {
    const response = await handle(request);
    assert.equal(response.ok, false, `${JSON.stringify(request)} should have been rejected`);
    assert.equal(response.error?.code, 'bad_request');
  }
  assert.equal(touched, false, 'a malformed request reached a port');
});

void test('control characters in a control-API string are rejected (terminal-escape injection guard)', async () => {
  // Regression (CWE-150): str() used to allow every control char except NUL, so an authenticated
  // peer could persist an ANSI escape into a name/subpath and have `lowscramble status` paint it
  // onto the operator's TTY. Reject C0/C1 controls up front.
  let touched = false;
  const handle = createControlHandler({
    ports: fakePorts({
      updateFolder: async () => {
        touched = true;
        return PAIR;
      },
    }),
  });
  const bad: ControlRequest[] = [
    { op: 'folder.update', vaultId: 'v1', pairId: 'p1', patch: { remoteSubpath: 'photos\u001b[2Jx' } },
    { op: 'folder.update', vaultId: 'v1', pairId: 'p1', patch: { remoteSubpath: 'a\rb' } },
    { op: 'folder.update', vaultId: 'v1', pairId: 'p1', patch: { excludes: ['ok', 'ev\u001bil'] } },
    { op: 'conflict.resolve', vaultId: 'v1', pairId: 'p1', path: 'note\u001b]0;x.md', keep: 'local' },
  ];
  for (const request of bad) {
    const response = await handle(request);
    assert.equal(response.ok, false, `${JSON.stringify(request)} should have been rejected`);
    assert.equal(response.error?.code, 'bad_request');
  }
  assert.equal(touched, false, 'a control-char field reached a port');
});

void test('excludes are bounded', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  const response = await handle({
    op: 'folder.update',
    vaultId: 'v1',
    pairId: 'p1',
    patch: { excludes: Array.from({ length: 500 }, () => '*.tmp') },
  });
  assert.equal(response.error?.code, 'bad_request');
});

void test('a machine backup may not be given a zero reserve or a zero budget', async () => {
  // Regression: both bounds started at 0, so `reserveBytes: 0` — what an empty number field posts —
  // was accepted end to end and silently deleted the 2 GB hard stop that keeps a 681 GB seed out of
  // `DailyUploadQuotaExceeded`, a NON-retryable 403 that takes every vault sync on the account down
  // with it for the rest of the window. A zero budget is refused too: that machine never runs again
  // and says only "waiting for quota", which is invisible until the day it is needed.
  let touched = false;
  const handle = createControlHandler({
    ports: fakePorts({
      createMachineBackup: async () => {
        touched = true;
        return MACHINE_INFO;
      },
      updateMachineBackup: async () => {
        touched = true;
        return MACHINE_INFO;
      },
    }),
  });
  const create = { displayName: 'Workstation (Windows)', os: 'windows' as const, sourcePaths: ['C:/'] };
  const bad: ControlRequest[] = [
    { op: 'backup.create', input: { ...create, reserveBytes: 0 } },
    { op: 'backup.create', input: { ...create, dailyBudgetBytes: 0 } },
    // A reserve below the settled 2 GB floor is refused as well: the brake only samples the
    // account figure once a minute, so a smaller one could not be enforced even if it were allowed.
    { op: 'backup.create', input: { ...create, reserveBytes: 100 * 1024 ** 2 } },
    { op: 'backup.update', machineId: 'm1', patch: { reserveBytes: 0 } },
    { op: 'backup.update', machineId: 'm1', patch: { dailyBudgetBytes: 0 } },
  ];
  for (const request of bad) {
    const response = await handle(request);
    assert.equal(response.ok, false, `${JSON.stringify(request)} should have been rejected`);
    // Rejected, never clamped: a silently-raised reserve would leave the caller believing it had
    // turned the guard off, and the card would then disagree with what was sent.
    assert.equal(response.error?.code, 'bad_request');
  }
  assert.equal(touched, false, 'a zeroed brake floor reached a port');

  // The settled defaults still pass, so the floor did not become a wall.
  const ok = await handle({
    op: 'backup.create',
    input: { ...create, reserveBytes: 2 * 1024 ** 3, dailyBudgetBytes: 68 * 1024 ** 3 },
  });
  assert.equal(ok.ok, true);
});

void test('burst settings pass through backup.update, and out-of-range ones are refused', async () => {
  // 0 is a legitimate burstWindowMinutes — the off switch — so only the 721/-1 ends are refused;
  // burstReserveBytes keeps the normal reserve floor, because it is the last thing between the
  // burst and the non-retryable quota 403.
  let seen: MachineBackupPatch | undefined;
  let created = false;
  const handle = createControlHandler({
    ports: fakePorts({
      createMachineBackup: async () => {
        created = true;
        return MACHINE_INFO;
      },
      updateMachineBackup: async (_machineId, patch) => {
        seen = patch;
        return MACHINE_INFO;
      },
    }),
  });
  const ok = await handle({
    op: 'backup.update',
    machineId: 'm1',
    patch: { burstWindowMinutes: 45, burstReserveBytes: 3 * 1024 ** 3 },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen, { burstWindowMinutes: 45, burstReserveBytes: 3 * 1024 ** 3 });

  const off = await handle({
    op: 'backup.update',
    machineId: 'm1',
    patch: { burstWindowMinutes: 0 },
  });
  assert.equal(off.ok, true);
  assert.deepEqual(seen, { burstWindowMinutes: 0 });

  const create = { displayName: 'Workstation (Windows)', os: 'windows' as const, sourcePaths: ['C:/'] };
  const bad: ControlRequest[] = [
    { op: 'backup.update', machineId: 'm1', patch: { burstWindowMinutes: 721 } },
    { op: 'backup.update', machineId: 'm1', patch: { burstWindowMinutes: -1 } },
    { op: 'backup.update', machineId: 'm1', patch: { burstReserveBytes: 0 } },
    { op: 'backup.update', machineId: 'm1', patch: { burstReserveBytes: 100 * 1024 ** 2 } },
    { op: 'backup.create', input: { ...create, burstWindowMinutes: 721 } },
    { op: 'backup.create', input: { ...create, burstWindowMinutes: -1 } },
    { op: 'backup.create', input: { ...create, burstReserveBytes: 0 } },
  ];
  for (const request of bad) {
    const response = await handle(request);
    assert.equal(response.ok, false, `${JSON.stringify(request)} should have been rejected`);
    // Rejected, never clamped: a silently narrowed window or raised floor would leave the caller
    // believing the burst was configured differently than it is.
    assert.equal(response.error?.code, 'bad_request');
  }
  assert.equal(created, false, 'a refused burst setting reached a port');
});

void test('daemon.shutdown defaults timeoutMs to two minutes when omitted', async () => {
  let seen: number | undefined;
  const handle = createControlHandler({
    ports: fakePorts({
      requestGracefulShutdown: (timeoutMs) => {
        seen = timeoutMs;
        return { accepted: true };
      },
    }),
  });
  const response = await handle({ op: 'daemon.shutdown' });
  assert.equal(response.ok, true);
  assert.equal(seen, 120_000);
});

void test('daemon.shutdown rejects an out-of-range timeoutMs rather than capping it', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  const response = await handle({ op: 'daemon.shutdown', timeoutMs: 10 ** 9 });
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'bad_request');
});

void test('while shutting down, every mutating op is refused but reads still work', async () => {
  // The drain window can legitimately last minutes. `vault.lock`/`vault.delete`/`folder.remove`/
  // `sync.cancel` all reach SyncEngine.cancel*(), which would kill the very job the drain is
  // waiting on — so nothing mutating may run until the daemon has actually restarted.
  let mutated = false;
  const handle = createControlHandler({
    ports: fakePorts({
      isShuttingDown: () => true,
      lockVault: async () => {
        mutated = true;
        return 'locked';
      },
    }),
  });

  const refused = await handle({ op: 'vault.lock', vaultId: 'v1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error?.code, 'busy');
  assert.equal(mutated, false, 'a mutating op reached a port during shutdown');

  // Reads stay available — a client must still be able to see what the daemon is doing.
  assert.equal((await handle({ op: 'status' })).ok, true);
  assert.equal((await handle({ op: 'vault.list' })).ok, true);

  // …and a second shutdown request is still answered (by its own idempotency guard), not blanket-refused.
  assert.equal((await handle({ op: 'daemon.shutdown' })).ok, true);
});

void test('diag.speedtest rejects a probe larger than the quota-protecting ceiling', async () => {
  // The probe spends real upload quota (ADR-0011) — an unbounded size is a way to burn the
  // account's daily allowance from a control request.
  let reached = false;
  const handle = createControlHandler({
    ports: fakePorts({
      runSpeedTest: async () => {
        reached = true;
        return { at: '2026-07-26T00:00:00.000Z', probeBytes: 1024, samples: [] };
      },
    }),
  });
  const response = await handle({ op: 'diag.speedtest', probeBytes: 1024 * 1024 * 1024 });
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'bad_request');
  assert.equal(reached, false, 'an oversized probe must not reach the port');
});

void test('a "clear the limit" null bandwidth survives validation as null', async () => {
  let seen: unknown = 'untouched';
  const handle = createControlHandler({
    ports: fakePorts({
      patchSettings: async (patch) => {
        seen = patch.bandwidthKiBps;
        return { ok: true } as const;
      },
    }),
  });
  const response = await handle({ op: 'settings.set', patch: { bandwidthKiBps: null } });
  assert.equal(response.ok, true);
  assert.equal(seen, null);
});

// ── settings.set never accepts a write it will not perform ───────────────────
//
// Regression for a bug found live: `{op:'settings.set', patch:{device:{resticPath:'…'}}}` answered
// `ok` and persisted nothing, because `settingsPatch()` rebuilds the patch field by field and
// anything it does not name is dropped on the floor. The daemon could not find restic at all, and
// the only working fix was a user-level environment variable.

/**
 * Absolute on the platform running the test. Not a constant: the validator normalises through the
 * same `resolve()` the settings loader uses, and on Windows a POSIX-absolute path picks up the
 * current drive letter — a real difference, not a quirk to assert around.
 */
const RESTIC_PATH = process.platform === 'win32' ? 'C:\\Tools\\restic\\restic.exe' : '/opt/homebrew/bin/restic';

void test('settings.set persists resticPath instead of silently dropping it', async () => {
  let seen: DeviceSettingsPatch | undefined;
  const handle = createControlHandler({
    ports: fakePorts({
      patchSettings: async (patch) => {
        seen = patch;
        return { ok: true, restartRequired: [] } as const;
      },
    }),
  });
  const response = await handle({ op: 'settings.set', patch: { resticPath: RESTIC_PATH } });
  assert.equal(response.ok, true);
  assert.equal(seen?.resticPath, RESTIC_PATH);
});

void test('settings.set clears a binary path when told null', async () => {
  let seen: DeviceSettingsPatch | undefined;
  const handle = createControlHandler({
    ports: fakePorts({
      patchSettings: async (patch) => {
        seen = patch;
        return { ok: true } as const;
      },
    }),
  });
  const response = await handle({ op: 'settings.set', patch: { resticPath: null } });
  assert.equal(response.ok, true);
  assert.equal(seen?.resticPath, null, 'null must survive as null — "resolve via PATH"');
});

void test('settings.set refuses a relative binary path rather than resolving it against the cwd', async () => {
  let reached = false;
  const handle = createControlHandler({
    ports: fakePorts({
      patchSettings: async () => {
        reached = true;
        return { ok: true } as const;
      },
    }),
  });
  const response = await handle({ op: 'settings.set', patch: { resticPath: 'restic' } });
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'bad_request');
  assert.match(response.error?.message ?? '', /resticPath/);
  assert.equal(reached, false);
});

void test('settings.set REJECTS a field it cannot set, naming it, instead of answering ok', async () => {
  let reached = false;
  const handle = createControlHandler({
    ports: fakePorts({
      patchSettings: async () => {
        reached = true;
        return { ok: true } as const;
      },
    }),
  });
  // The exact shape sent live: the caller nested the device settings one level too deep, and the
  // old validator answered `ok` having written precisely nothing.
  const response = await handle({
    op: 'settings.set',
    patch: { device: { resticPath: 'C:/restic/restic.exe' } } as unknown as DeviceSettingsPatch,
  });
  assert.equal(response.ok, false);
  assert.equal(response.error?.code, 'bad_request');
  assert.match(response.error?.message ?? '', /"device"/, 'the refusal must name the offending field');
  assert.equal(reached, false, 'a patch that cannot be honoured must never reach the port');
});

void test('settings.set reports which patched fields are not live until a restart', async () => {
  const handle = createControlHandler({
    ports: fakePorts({
      patchSettings: async () => ({ ok: true, restartRequired: ['rclonePath'] }) as const,
    }),
  });
  const response = await handle({ op: 'settings.set', patch: { rclonePath: '/usr/local/bin/rclone' } });
  assert.equal(response.ok, true);
  assert.deepEqual((response.data as { restartRequired?: string[] }).restartRequired, ['rclonePath']);
});

// ── secrets ──────────────────────────────────────────────────────────────────

void test('a passphrase never appears in a response or a log line', async () => {
  const passphrase = 'correct horse battery staple';
  const logged: string[] = [];
  const handle = createControlHandler({
    ports: fakePorts({
      createVault: async () => {
        throw named('VaultValidationError', 'A vault named "Photos" already exists.');
      },
      unlockVault: async () => {
        throw named('WrongPassphraseError', 'Wrong passphrase or corrupt keystore');
      },
    }),
    logger: {
      debug: (m, f) => logged.push(`${m} ${JSON.stringify(f)}`),
      info: (m, f) => logged.push(`${m} ${JSON.stringify(f)}`),
      warn: (m, f) => logged.push(`${m} ${JSON.stringify(f)}`),
      error: (m, f) => logged.push(`${m} ${JSON.stringify(f)}`),
      addSecret: () => undefined,
    },
  });

  const create = await handle({
    op: 'vault.create',
    input: { name: 'Photos', defaultMode: 'sync', passphrase },
  });
  const unlock = await handle({ op: 'vault.unlock', vaultId: 'v1', passphrase });
  assert.equal(create.ok, false);
  assert.equal(unlock.error?.code, 'unauthorized');
  for (const payload of [JSON.stringify(create), JSON.stringify(unlock), logged.join('\n')]) {
    assert.ok(!payload.includes(passphrase), 'the passphrase escaped');
  }
});

// ── ADR-0014: creating a vault without our own encryption layer ──────────────

void test('vault.create needs NO passphrase by default — the control API must not demand one', async () => {
  let seen: VaultCreateInput | undefined;
  const handle = createControlHandler({
    ports: { ...fakePorts(), createVault: async (input) => ((seen = input), VAULT) },
  });
  // Exactly what the GUI sends for the default (Scramble-only) vault.
  const res = await handle({ op: 'vault.create', input: { name: 'Photos', defaultMode: 'sync' } });
  assert.equal(res.ok, true, res.error?.message);
  assert.equal(seen?.passphrase, undefined);
  assert.equal(seen?.encryption, undefined, 'omitted means the default; the manager decides');
});

void test('vault.create passes an unwanted passphrase THROUGH so it can be refused, not dropped', async () => {
  let seen: VaultCreateInput | undefined;
  const handle = createControlHandler({
    ports: { ...fakePorts(), createVault: async (input) => ((seen = input), VAULT) },
  });
  await handle({
    op: 'vault.create',
    input: { name: 'Photos', defaultMode: 'sync', encryption: 'scramble', passphrase: 'hunter2hunter2' },
  });
  // Silently dropping it would turn "protect this with my passphrase" into "store it unprotected".
  assert.equal(seen?.passphrase, 'hunter2hunter2');
});

void test('vault.create with encryption:passphrase still requires a passphrase', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  const res = await handle({
    op: 'vault.create',
    input: { name: 'Photos', defaultMode: 'sync', encryption: 'passphrase' },
  });
  assert.equal(res.error?.code, 'bad_request');
});

void test('vault.create rejects an unrecognised encryption rather than guessing', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  const res = await handle({
    op: 'vault.create',
    // Deliberately off-contract: the wire is untyped, so the validator must reject it.
    input: { name: 'Photos', defaultMode: 'sync', encryption: 'none' } as unknown as VaultCreateInput,
  });
  assert.equal(res.error?.code, 'bad_request');
});

// ── back-pressure ────────────────────────────────────────────────────────────

void test('a chatty client is rate-limited rather than served forever', async () => {
  const handle = createControlHandler({
    ports: fakePorts(),
    rate: { capacity: 3, refillPerSecond: 0.0001 },
  });
  const codes: (string | undefined)[] = [];
  for (let i = 0; i < 5; i += 1) {
    codes.push((await handle({ op: 'vault.list' })).error?.code);
  }
  assert.deepEqual(codes, [undefined, undefined, undefined, 'busy', 'busy']);
});

void test('mutating ops are serialised, and the backlog is bounded', async () => {
  let active = 0;
  let maxActive = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handle = createControlHandler({
    ports: fakePorts({
      lockVault: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return 'locked';
      },
    }),
    maxQueuedMutations: 2,
  });

  const first = handle({ op: 'vault.lock', vaultId: 'v1' });
  const second = handle({ op: 'vault.lock', vaultId: 'v1' });
  const third = await handle({ op: 'vault.lock', vaultId: 'v1' });
  assert.equal(third.error?.code, 'busy', 'the third mutation should be shed, not queued');

  release?.();
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
  assert.equal(maxActive, 1, 'two mutating ops ran concurrently');
});

void test('a read op is not blocked by a stuck mutation', async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handle = createControlHandler({
    ports: fakePorts({
      lockVault: async () => {
        await gate;
        return 'locked';
      },
    }),
  });
  const stuck = handle({ op: 'vault.lock', vaultId: 'v1' });
  const read = await handle({ op: 'vault.list' });
  assert.equal(read.ok, true);
  release?.();
  await stuck;
});

test('backup.proof passes a valid report to the port, field by field, with no way to set the time', async () => {
  let seen: unknown;
  const handle = createControlHandler({
    ports: fakePorts({
      recordMachineProof: async (machineId, report) => {
        seen = { machineId, report };
        return { state: 'fresh', tier: report.tier };
      },
    }),
  });
  const ok = await handle({
    op: 'backup.proof',
    machineId: 'm1',
    proof: { tier: 'booted', ok: true, snapshotId: 'a1b2c3d4e5f60718', message: 'login prompt', reporter: 'lowprime' },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen, {
    machineId: 'm1',
    report: { tier: 'booted', ok: true, snapshotId: 'a1b2c3d4e5f60718', message: 'login prompt', reporter: 'lowprime' },
  });
});

test('backup.proof refuses what it would otherwise drop or invent, and never reaches the port', async () => {
  let touched = false;
  const handle = createControlHandler({
    ports: fakePorts({
      recordMachineProof: async () => {
        touched = true;
        return { state: 'fresh' };
      },
    }),
  });
  const good = { tier: 'restored', ok: true, snapshotId: 'a1b2c3d4e5f60718', message: 'ok' };
  const bad: unknown[] = [
    { ...good, at: '2030-01-01T00:00:00Z' }, // no backdating or post-dating: `at` is not a field
    { ...good, extra: 1 },
    { ...good, tier: 'perfect' },
    { ...good, tier: undefined },
    { ...good, ok: 'yes' },
    { ...good, ok: undefined },
    { ...good, message: '' },
    { ...good, message: '   ' },
    { ...good, message: 'x'.repeat(2001) },
    { ...good, snapshotId: undefined }, // a pass must name its restore point
    'not an object',
    null,
    [],
  ];
  for (const proof of bad) {
    const response = await handle({ op: 'backup.proof', machineId: 'm1', proof } as unknown as ControlRequest);
    assert.equal(response.ok, false, `${JSON.stringify(proof)} should have been rejected`);
    assert.equal(response.error?.code, 'bad_request');
  }
  const noMachine = await handle({ op: 'backup.proof', machineId: '', proof: good } as unknown as ControlRequest);
  assert.equal(noMachine.ok, false);
  assert.equal(touched, false, 'a malformed proof reached the port');
});

test('backup.proof maps an unknown machine to not_found and a core validation error to bad_request', async () => {
  const handle = createControlHandler({
    ports: fakePorts({
      recordMachineProof: async (machineId) => {
        if (machineId === 'ghost') throw named('MachineBackupNotFoundError', 'no such machine');
        throw named('RestoreProofError', 'snapshotId must be hex');
      },
    }),
  });
  const proof = { tier: 'readable', ok: false, message: 'x' } as const;
  assert.equal((await handle({ op: 'backup.proof', machineId: 'ghost', proof })).error?.code, 'not_found');
  assert.equal((await handle({ op: 'backup.proof', machineId: 'm1', proof })).error?.code, 'bad_request');
});

void test('network.decide only passes a closed choice and a sane cap to the port', async () => {
  const seen: { choice: string; capBytes: number | undefined }[] = [];
  const handle = createControlHandler({
    ports: fakePorts({
      networkDecide: async (choice, capBytes) => {
        seen.push({ choice, capBytes });
        return NETWORK_INFO;
      },
    }),
  });

  const ok = await handle({ op: 'network.decide', choice: 'allow', capBytes: 5 * 1024 ** 3 });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen, [{ choice: 'allow', capBytes: 5 * 1024 ** 3 }]);

  const refused: unknown[] = [
    { op: 'network.decide', choice: 'delete-everything' },
    { op: 'network.decide' },
    { op: 'network.decide', choice: 'wait', capBytes: 1024 ** 3 },
    { op: 'network.decide', choice: 'trust-network', capBytes: 1024 ** 3 },
    { op: 'network.decide', choice: 'allow', capBytes: 'lots' },
    { op: 'network.decide', choice: 'allow', capBytes: -1 },
    { op: 'network.decide', choice: 'allow', capBytes: 2 ** 60 },
    { op: 'network.decide', choice: 'allow', expectedNetwork: 'x' },
    { op: 'network.decide', choice: 'trust-network', expectedNetwork: 7 },
  ];
  for (const request of refused) {
    const response = await handle(request as ControlRequest);
    assert.equal(response.ok, false, JSON.stringify(request));
    assert.equal(response.error?.code, 'bad_request', JSON.stringify(request));
  }
  // Nothing refused reached the port.
  assert.equal(seen.length, 1);
});

void test('network.status asks the port and returns its reading', async () => {
  const handle = createControlHandler({ ports: fakePorts() });
  const response = (await handle({ op: 'network.status' })) as ControlResponse<{ network: NetworkGateInfo }>;
  assert.equal(response.ok, true);
  assert.equal(response.data?.network.cost.kind, 'unmetered');
});
