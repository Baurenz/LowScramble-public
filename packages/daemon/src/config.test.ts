import assert from 'node:assert/strict';
import test from 'node:test';
import { DaemonUsageError, parseDaemonArgs, resolveControlToken } from './config.js';

const EMPTY: NodeJS.ProcessEnv = {};

void test('defaults are socket-only, info-level, no tailscale', () => {
  const config = parseDaemonArgs([], EMPTY);
  assert.equal(config.tailscale, false);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.socketPath, undefined);
  assert.equal(config.configDir, undefined);
  assert.equal(config.bootstrapKeystore, false);
});

void test('flags parse in both --flag value and --flag=value form', () => {
  const config = parseDaemonArgs(
    ['--config-dir', '/srv/scramblesync', '--socket=/run/ss.sock', '--log-level', 'debug'],
    EMPTY,
  );
  assert.equal(config.configDir, '/srv/scramblesync');
  assert.equal(config.socketPath, '/run/ss.sock');
  assert.equal(config.logLevel, 'debug');
});

void test('--tailscale takes an optional inline port', () => {
  assert.equal(parseDaemonArgs(['--tailscale'], EMPTY).tailscalePort, undefined);
  assert.equal(parseDaemonArgs(['--tailscale=41234'], EMPTY).tailscalePort, 41234);
  assert.equal(parseDaemonArgs(['--tailscale', '--tailscale-port', '5000'], EMPTY).tailscalePort, 5000);
  assert.throws(() => parseDaemonArgs(['--tailscale-port', 'http'], EMPTY), DaemonUsageError);
});

void test('the environment supplies the same settings as the flags', () => {
  const config = parseDaemonArgs([], {
    SCRAMBLESYNC_CONFIG_DIR: '/var/lib/ss',
    SCRAMBLESYNC_SOCKET: '/run/ss.sock',
    SCRAMBLESYNC_TAILSCALE: '1',
    SCRAMBLESYNC_TAILSCALE_PORT: '47001',
    SCRAMBLESYNC_LOG_LEVEL: 'warn',
  });
  assert.equal(config.configDir, '/var/lib/ss');
  assert.equal(config.socketPath, '/run/ss.sock');
  assert.equal(config.tailscale, true);
  assert.equal(config.tailscalePort, 47001);
  assert.equal(config.logLevel, 'warn');
});

void test('a token on the command line is refused outright', () => {
  // argv is world-readable (`/proc/<pid>/cmdline`, `ps aux`) — accepting the flag "just this
  // once" would publish the ADR-0007 credential to every local user.
  assert.throws(() => parseDaemonArgs(['--token', 'abc123'], EMPTY), DaemonUsageError);
  assert.throws(() => parseDaemonArgs(['--token=abc123'], EMPTY), DaemonUsageError);
});

void test('unknown flags and bad values fail loudly', () => {
  assert.throws(() => parseDaemonArgs(['--socket'], EMPTY), DaemonUsageError);
  assert.throws(() => parseDaemonArgs(['--log-level', 'chatty'], EMPTY), DaemonUsageError);
  assert.throws(() => parseDaemonArgs(['--nope'], EMPTY), DaemonUsageError);
  assert.throws(() => parseDaemonArgs(['--config-dir', 'relative'], EMPTY), DaemonUsageError);
});

void test('the token comes from a file, a systemd credential, or the environment — in that order', () => {
  const files: Record<string, string> = {
    '/etc/ss/token': 'from-file\n',
    '/run/creds/control-token': 'from-credential\n',
  };
  const read = (path: string): string => {
    const value = files[path];
    if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return value;
  };

  const withFile = parseDaemonArgs(['--token-file', '/etc/ss/token'], EMPTY);
  assert.equal(
    resolveControlToken(withFile, { CREDENTIALS_DIRECTORY: '/run/creds', SCRAMBLESYNC_TOKEN: 'env' }, read),
    'from-file',
  );

  const bare = parseDaemonArgs([], EMPTY);
  assert.equal(
    resolveControlToken(bare, { CREDENTIALS_DIRECTORY: '/run/creds', SCRAMBLESYNC_TOKEN: 'env' }, read),
    'from-credential',
  );
  assert.equal(resolveControlToken(bare, { SCRAMBLESYNC_TOKEN: 'env-token' }, read), 'env-token');
  assert.equal(resolveControlToken(bare, EMPTY, read), undefined);
});

void test('an unreadable or empty token file is an error, not a silent fallback', () => {
  const config = parseDaemonArgs(['--token-file', '/etc/ss/token'], EMPTY);
  assert.throws(
    () =>
      resolveControlToken(config, EMPTY, () => {
        throw new Error('EACCES');
      }),
    DaemonUsageError,
  );
  assert.throws(() => resolveControlToken(config, EMPTY, () => '   \n'), DaemonUsageError);
});

void test('SCRAMBLESYNC_TOKEN_FILE is honoured like the flag', () => {
  const config = parseDaemonArgs([], { SCRAMBLESYNC_TOKEN_FILE: '/etc/ss/token' });
  assert.equal(config.tokenFile, '/etc/ss/token');
  assert.equal(resolveControlToken(config, EMPTY, () => 'file-token\n'), 'file-token');
});
