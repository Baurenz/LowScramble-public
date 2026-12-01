import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCli, parseSettingsPatch, DEFAULT_ACTIVITY_LIMIT, type ParseContext } from './args.js';
import { resolveTarget } from './connect.js';
import { UsageError, EXIT_USAGE, EXIT_UNREACHABLE, controlErrorExitCode } from './errors.js';

const CTX: ParseContext = { cwd: '/home/sam/work', env: {} };
const ctxWith = (env: NodeJS.ProcessEnv): ParseContext => ({ cwd: CTX.cwd, env });

function plan(argv: string[], ctx: ParseContext = CTX): ReturnType<typeof parseCli>['plan'] {
  return parseCli(argv, ctx).plan;
}

function usageError(argv: string[], ctx: ParseContext = CTX): UsageError {
  try {
    parseCli(argv, ctx);
  } catch (err) {
    assert.ok(err instanceof UsageError, `expected a UsageError, got ${String(err)}`);
    return err;
  }
  throw new Error(`expected "${argv.join(' ')}" to be a usage error`);
}

// ── dispatch ─────────────────────────────────────────────────────────────────

test('bare invocation and --help render help, not an error', () => {
  assert.deepEqual(plan([]), { kind: 'help' });
  assert.deepEqual(plan(['--help']), { kind: 'help' });
  assert.deepEqual(plan(['help']), { kind: 'help' });
  assert.deepEqual(plan(['help', 'vault']), { kind: 'help', topic: 'vault' });
  assert.deepEqual(plan(['vault', '--help']), { kind: 'help', topic: 'vault' });
  // A subcommand group with no verb is a help request, not a crash.
  assert.deepEqual(plan(['vault']), { kind: 'help', topic: 'vault' });
  assert.deepEqual(plan(['folder']), { kind: 'help', topic: 'folder' });
  assert.deepEqual(plan(['sync']), { kind: 'help', topic: 'sync' });
  assert.deepEqual(plan(['settings']), { kind: 'help', topic: 'settings' });
});

test('status / logout / version', () => {
  assert.deepEqual(plan(['status']), { kind: 'status' });
  assert.deepEqual(plan(['status', '--json']), { kind: 'status' });
  assert.equal(parseCli(['status', '--json'], CTX).global.json, true);
  assert.deepEqual(plan(['logout']), { kind: 'logout' });
  assert.deepEqual(plan(['--version']), { kind: 'version' });
  assert.deepEqual(plan(['-V']), { kind: 'version' });
});

test('login requires something that looks like an email', () => {
  assert.deepEqual(plan(['login', 'a@b.de']), { kind: 'login', email: 'a@b.de' });
  assert.match(usageError(['login', 'nope']).message, /email/);
  assert.match(usageError(['login']).message, /missing <email>/);
});

// ── vaults ───────────────────────────────────────────────────────────────────

test('vault add defaults to sync mode and accepts an explicit remote path', () => {
  assert.deepEqual(plan(['vault', 'add', 'photos']), { kind: 'vault.add', name: 'photos', mode: 'sync' });
  assert.deepEqual(plan(['vault', 'add', 'photos', '--mode', 'backup']), {
    kind: 'vault.add',
    name: 'photos',
    mode: 'backup',
  });
  assert.deepEqual(plan(['vault', 'add', 'photos', '--remote', '/vaults/photos']), {
    kind: 'vault.add',
    name: 'photos',
    mode: 'sync',
    scrambleRemotePath: '/vaults/photos',
  });
});

test('an invalid --mode is rejected with both modes named', () => {
  const err = usageError(['vault', 'add', 'photos', '--mode', 'twoway']);
  assert.match(err.message, /"sync" or "backup"/);
  assert.equal(err.exitCode, EXIT_USAGE);
});

test('vault rm carries --delete-remote through, but never together with --json', () => {
  assert.deepEqual(plan(['vault', 'rm', 'v1']), { kind: 'vault.rm', vaultId: 'v1', deleteRemote: false });
  assert.deepEqual(plan(['vault', 'rm', 'v1', '--delete-remote']), {
    kind: 'vault.rm',
    vaultId: 'v1',
    deleteRemote: true,
  });
  // Destroying cloud ciphertext needs an interactive typed confirmation, so it cannot be scripted.
  assert.match(usageError(['vault', 'rm', 'v1', '--delete-remote', '--json']).message, /--json/);
});

test('vault unlock/lock and unknown subcommands', () => {
  assert.deepEqual(plan(['vault', 'unlock', 'v1']), { kind: 'vault.unlock', vaultId: 'v1' });
  assert.deepEqual(plan(['vault', 'lock', 'v1']), { kind: 'vault.lock', vaultId: 'v1' });
  assert.match(usageError(['vault', 'frobnicate']).message, /unknown "vault" subcommand/);
  assert.match(usageError(['vault', 'unlock', 'v1', 'extra']).message, /unexpected argument "extra"/);
});

// ── folders ──────────────────────────────────────────────────────────────────

test('folder add absolutises a relative local path against the cwd', () => {
  assert.deepEqual(plan(['folder', 'add', 'v1', 'photos']), {
    kind: 'folder.add',
    vaultId: 'v1',
    localPath: '/home/sam/work/photos',
  });
  assert.deepEqual(plan(['folder', 'add', 'v1', '/srv/photos', '--remote', 'pics', '--mode', 'backup']), {
    kind: 'folder.add',
    vaultId: 'v1',
    localPath: '/srv/photos',
    remoteSubpath: 'pics',
    mode: 'backup',
  });
});

test('folder add refuses a relative path when --host targets another machine', () => {
  // Our cwd means nothing on the remote daemon — guessing would silently sync the wrong tree.
  const err = usageError(['folder', 'add', 'v1', 'photos', '--host', '100.64.1.2']);
  assert.match(err.message, /relative path/);
  assert.deepEqual(plan(['folder', 'add', 'v1', '/srv/photos', '--host', '100.64.1.2']), {
    kind: 'folder.add',
    vaultId: 'v1',
    localPath: '/srv/photos',
  });
});

test('folder list / rm', () => {
  assert.deepEqual(plan(['folder', 'list', 'v1']), { kind: 'folder.list', vaultId: 'v1' });
  assert.deepEqual(plan(['folder', 'rm', 'v1', 'p1']), { kind: 'folder.rm', vaultId: 'v1', pairId: 'p1' });
  assert.match(usageError(['folder', 'rm', 'v1']).message, /missing <pairId>/);
});

// ── sync ─────────────────────────────────────────────────────────────────────

test('sync now/cancel take an optional pair, resync requires one', () => {
  assert.deepEqual(plan(['sync', 'now', 'v1']), { kind: 'sync.now', vaultId: 'v1' });
  assert.deepEqual(plan(['sync', 'now', 'v1', 'p1']), { kind: 'sync.now', vaultId: 'v1', pairId: 'p1' });
  assert.deepEqual(plan(['sync', 'cancel', 'v1']), { kind: 'sync.cancel', vaultId: 'v1' });
  assert.deepEqual(plan(['sync', 'resync', 'v1', 'p1']), { kind: 'sync.resync', vaultId: 'v1', pairId: 'p1' });
  // Vault-wide re-baselining by accident would re-establish every pair's baseline at once.
  assert.match(usageError(['sync', 'resync', 'v1']).message, /missing <pairId>/);
});

test('-f sets follow without changing the plan', () => {
  const cli = parseCli(['sync', 'now', 'v1', '-f'], CTX);
  assert.deepEqual(cli.plan, { kind: 'sync.now', vaultId: 'v1' });
  assert.equal(cli.global.follow, true);
});

// ── conflicts ────────────────────────────────────────────────────────────────

test('conflicts list, optionally scoped to a vault', () => {
  assert.deepEqual(plan(['conflicts']), { kind: 'conflict.list' });
  assert.deepEqual(plan(['conflicts', 'v1']), { kind: 'conflict.list', vaultId: 'v1' });
});

test('conflicts resolve requires --keep local|remote', () => {
  assert.deepEqual(plan(['conflicts', 'resolve', 'v1', 'p1', 'a/b.txt', '--keep', 'local']), {
    kind: 'conflict.resolve',
    vaultId: 'v1',
    pairId: 'p1',
    path: 'a/b.txt',
    keep: 'local',
  });
  assert.match(usageError(['conflicts', 'resolve', 'v1', 'p1', 'a.txt']).message, /--keep is required/);
  assert.match(
    usageError(['conflicts', 'resolve', 'v1', 'p1', 'a.txt', '--keep', 'newest']).message,
    /"local" or "remote"/,
  );
});

// ── activity ─────────────────────────────────────────────────────────────────

test('activity limit defaults and validates', () => {
  assert.deepEqual(plan(['activity']), { kind: 'activity', limit: DEFAULT_ACTIVITY_LIMIT });
  assert.deepEqual(plan(['activity', '-n', '5']), { kind: 'activity', limit: 5 });
  assert.match(usageError(['activity', '-n', '0']).message, /between 1 and 10000/);
  assert.match(usageError(['activity', '-n', 'lots']).message, /positive integer/);
});

// ── settings ─────────────────────────────────────────────────────────────────

test('settings set coerces values into a typed patch', () => {
  assert.deepEqual(parseSettingsPatch('deviceName', 'homeserver'), { deviceName: 'homeserver' });
  assert.deepEqual(parseSettingsPatch('autoSyncEnabled', 'off'), { autoSyncEnabled: false });
  assert.deepEqual(parseSettingsPatch('auto-sync-enabled', 'yes'), { autoSyncEnabled: true });
  assert.deepEqual(parseSettingsPatch('launchAtLogin', 'true'), { launchAtLogin: true });
  assert.deepEqual(parseSettingsPatch('bandwidthKiBps', '2048'), { bandwidthKiBps: 2048 });
  // "no limit" must be expressible, and is null (≠ omitted, which means "leave unchanged").
  assert.deepEqual(parseSettingsPatch('bandwidth', 'unlimited'), { bandwidthKiBps: null });
  assert.deepEqual(parseSettingsPatch('bandwidth', '0'), { bandwidthKiBps: null });
});

test('settings set rejects unknown keys and non-boolean booleans', () => {
  assert.match(usageError(['settings', 'set', 'colour', 'blue']).message, /unknown setting/);
  assert.match(usageError(['settings', 'set', 'autoSyncEnabled', 'maybe']).message, /boolean/);
  assert.deepEqual(plan(['settings', 'get']), { kind: 'settings.get' });
});

// ── global options & transport ───────────────────────────────────────────────

test('a token is never accepted from argv', () => {
  // argv is world-readable via /proc/<pid>/cmdline — the whole point of the rejection.
  const err = usageError(['status', '--token', 'hunter2']);
  assert.match(err.message, /refusing to accept a bearer token/);
  assert.match(err.hint ?? '', /SCRAMBLESYNC_TOKEN/);
});

test('--host/--port defaults and env fallbacks', () => {
  const a = parseCli(['status', '--host', '100.100.1.2'], CTX).global;
  assert.equal(a.host, '100.100.1.2');
  assert.equal(a.port, 47433, 'defaults to the ADR-0007 port');

  const b = parseCli(['status', '--host', '100.100.1.2', '--port', '9000'], CTX).global;
  assert.equal(b.port, 9000);

  const c = parseCli(['status'], ctxWith({ SCRAMBLESYNC_HOST: '100.64.0.9', SCRAMBLESYNC_PORT: '1234' })).global;
  assert.equal(c.host, '100.64.0.9');
  assert.equal(c.port, 1234);

  assert.equal(parseCli(['status'], CTX).global.host, undefined);
  assert.match(usageError(['status', '--port', '9000']).message, /no meaning without --host/);
});

test('--host outside the tailnet range is refused before any connection is attempted', () => {
  // ADR-0007: this transport may only ever dial a literal Tailscale IP.
  for (const host of ['8.8.8.8', '127.0.0.1', '0.0.0.0', 'daemon.example.com', '100.64.0.999']) {
    assert.throws(
      () => resolveTarget({ json: false, follow: false, yes: false, host, port: 47433 }),
      UsageError,
      `expected ${host} to be rejected`,
    );
  }
  assert.deepEqual(resolveTarget({ json: false, follow: false, yes: false, host: '100.127.3.4', port: 47433 }), {
    kind: 'tcp',
    host: '100.127.3.4',
    port: 47433,
  });
});

test('with no --host the default target is the local unix socket / named pipe', () => {
  const target = resolveTarget({ json: false, follow: false, yes: false });
  assert.equal(target.kind, 'unix');
});

test('--color and --no-color are mutually exclusive; --no-color wins over auto', () => {
  assert.equal(parseCli(['status', '--no-color'], CTX).global.color, false);
  assert.equal(parseCli(['status', '--color'], CTX).global.color, true);
  assert.equal(parseCli(['status'], CTX).global.color, undefined);
  assert.match(usageError(['status', '--color', '--no-color']).message, /mutually exclusive/);
});

test('unknown commands and unknown options are usage errors', () => {
  assert.equal(usageError(['frobnicate']).exitCode, EXIT_USAGE);
  assert.equal(usageError(['status', '--wat']).exitCode, EXIT_USAGE);
});

// ── exit-code mapping ────────────────────────────────────────────────────────

test('daemon error codes map to stable exit codes', () => {
  // bad_request is the daemon telling us the arguments were wrong → same code as our own parser.
  assert.equal(controlErrorExitCode('bad_request'), EXIT_USAGE);
  for (const code of ['locked', 'logged_out', 'not_found', 'busy', 'internal', 'rclone_failed']) {
    assert.equal(controlErrorExitCode(code), 1, code);
  }
  assert.equal(EXIT_UNREACHABLE, 3);
});

// ── proof / verify --record ──────────────────────────────────────────────────

test('proof needs a tier, a verdict and a message — and refuses a verdict of both kinds', () => {
  const p = plan(['proof', 'lowstudio', '--tier', 'booted', '--pass', '--snapshot', 'a1b2c3d4', '--message', 'reached login']);
  assert.equal(p.kind, 'proof');
  assert.ok(p.kind === 'proof' && p.ok && p.tier === 'booted' && p.snapshotId === 'a1b2c3d4');
  usageError(['proof', 'lowstudio', '--tier', 'booted', '--message', 'x']);
  usageError(['proof', 'lowstudio', '--tier', 'booted', '--pass', '--fail', '--message', 'x']);
  usageError(['proof', 'lowstudio', '--tier', 'perfect', '--pass', '--message', 'x']);
});

test('verify --record-to takes only a tailnet address', () => {
  usageError(['verify', 'lowstudio', '--passphrase-file', '/p', '--record', '--record-to', '8.8.8.8']);
});
