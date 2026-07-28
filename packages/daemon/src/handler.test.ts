import assert from 'node:assert/strict';
import test from 'node:test';
import type { FolderPair, Vault } from '@lowscramble/core';
import type {
  ControlOp,
  ControlRequest,
  ControlResponse,
  DaemonStatus,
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
    listConflicts: () => [],
    resolveConflict: async () => undefined,
    getSettings: () => ({ device: {}, global: {} }),
    patchSettings: async () => undefined,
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
        throw new Error('ENOENT: /home/lowry/.config/scramblesync/keystore.enc is unreadable');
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
  const err = Object.assign(new Error("ENOENT: no such file or directory, open '/home/lowry/secret'"), {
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
  assert.ok(!(response.error?.message ?? '').includes('/home/lowry/secret'));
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
      },
    }),
  });
  const response = await handle({ op: 'settings.set', patch: { bandwidthKiBps: null } });
  assert.equal(response.ok, true);
  assert.equal(seen, null);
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
