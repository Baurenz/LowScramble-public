import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { test } from 'node:test';

import {
  BRIDGE_PASSWORD_ENV,
  BRIDGE_SECRET_REF,
  BridgePasswordMissingError,
  BridgeSupervisor,
  DEFAULT_BRIDGE_URL,
  DEFAULT_BRIDGE_USER,
  assertLoopbackBindHost,
  buildBridgeArgs,
  bridgeUrl,
  classifyBridgeLogLine,
  parseBridgeServingUrl,
  probeBridge,
  verdictForProbe,
  type BridgeCondition,
} from './BridgeSupervisor.js';
import {
  DEFAULT_BASE_REMOTE_NAME,
  baseRemoteEnv,
  buildVaultRemoteEnv,
  joinRemotePath,
  normaliseRemotePath,
  obscure,
  remoteNameForVault,
  vaultCryptRemoteEnv,
  vaultFsSpec,
} from './RcloneRemotes.js';
import { WEBDAV_UNSYNCABLE_NAME_EXCLUDES } from '../rclone/env.js';
import { REDACTED, redactToString } from '../rclone/redact.js';
import { reveal } from '../rclone/obscure.js';
import type { CryptOptions } from '../vaults/types.js';
import type { SecretRef, SecretStore } from '../secrets/SecretStore.js';

const IS_WINDOWS = process.platform === 'win32';
const CRYPT: CryptOptions = { filenameEncryption: 'standard', directoryNameEncryption: true };

/** In-memory `SecretStore`; the transport layer only ever `get`s. */
class FakeSecretStore implements SecretStore {
  readonly backend = 'encrypted-file' as const;
  readonly #values = new Map<string, string>();
  constructor(values: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(values)) this.#values.set(k, v);
  }
  isUnlocked(): boolean {
    return true;
  }
  async unlock(): Promise<void> {
    /* always unlocked */
  }
  async get(ref: SecretRef): Promise<string | null> {
    return this.#values.get(ref.key) ?? null;
  }
  async set(ref: SecretRef, value: string): Promise<void> {
    this.#values.set(ref.key, value);
  }
  async delete(ref: SecretRef): Promise<void> {
    this.#values.delete(ref.key);
  }
  async list(): Promise<SecretRef[]> {
    return [...this.#values.keys()].map((key) => ({ key }));
  }
}

function fakeFetch(handler: (url: string, init: RequestInit | undefined) => Response): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    handler(String(input), init)) as unknown as typeof fetch;
}

function throwingFetch(err: unknown): typeof fetch {
  return (async () => {
    throw err;
  }) as unknown as typeof fetch;
}

function connRefused(): Error {
  const err = new TypeError('fetch failed');
  (err as { cause?: unknown }).cause = { code: 'ECONNREFUSED' };
  return err;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/** Poll until `predicate()` holds, or fail the test. Beats sleeping a fixed, flaky interval. */
async function waitFor(predicate: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(10);
  }
}

// ── RcloneRemotes: env-map construction ──────────────────────────────────────

test('the Scramble-unsyncable name excludes are exactly the two live-verified patterns', () => {
  // Pinned byte-for-byte on purpose. rclone anchors a `{{regex}}` filter as `(^|/)(…)$` — a whole
  // path segment — so dropping either `.*` silently turns "contains an astral char" into "IS one
  // astral char" and matches nothing (that is how the first draft failed live). The `/**` twin is
  // what makes it a DIRECTORY rule too; without it backup mode's `--create-empty-src-dirs` still
  // creates the astral-named folder and fails on the MKCOL instead. Verified 2026-09-22 with
  // `rclone --dump filters` and a local↔local sync.
  assert.deepEqual([...WEBDAV_UNSYNCABLE_NAME_EXCLUDES], [
    String.raw`{{.*[\x{10000}-\x{10FFFF}].*}}`,
    String.raw`{{.*[\x{10000}-\x{10FFFF}].*}}/**`,
  ]);
  // The range is the astral planes and nothing below them: a BMP name (`Café 写真 ：`) must not
  // match, or the exclude would start dropping ordinary non-Latin filenames from the cloud copy.
  const range = /\[\\x\{10000\}-\\x\{10FFFF\}\]/;
  for (const pattern of WEBDAV_UNSYNCABLE_NAME_EXCLUDES) assert.match(pattern, range);
});

test('baseRemoteEnv produces exactly the webdav keys rclone expects', () => {
  const pass = obscure('bridge-pw');
  const env = baseRemoteEnv('scramble', {
    url: DEFAULT_BRIDGE_URL,
    user: DEFAULT_BRIDGE_USER,
    obscuredPass: pass,
  });
  assert.deepEqual(Object.keys(env).sort(), [
    'RCLONE_CONFIG_SCRAMBLE_ENCODING',
    'RCLONE_CONFIG_SCRAMBLE_PASS',
    'RCLONE_CONFIG_SCRAMBLE_TYPE',
    'RCLONE_CONFIG_SCRAMBLE_URL',
    'RCLONE_CONFIG_SCRAMBLE_USER',
    'RCLONE_CONFIG_SCRAMBLE_VENDOR',
  ]);
  assert.equal(env['RCLONE_CONFIG_SCRAMBLE_TYPE'], 'webdav');
  assert.equal(env['RCLONE_CONFIG_SCRAMBLE_URL'], DEFAULT_BRIDGE_URL);
  assert.equal(env['RCLONE_CONFIG_SCRAMBLE_USER'], 'admin');
  assert.equal(env['RCLONE_CONFIG_SCRAMBLE_VENDOR'], 'other');
  // Without this, rclone's webdav backend defaults to NO escaping at all for `vendor: other` — a
  // `:` or `|` in a filename reaches the Scramble bridge raw and the upload fails outright with no
  // retry that could succeed. Pin the characters that matter, not the whole preset string, so this
  // doesn't false-positive if rclone reorders its own default token list in a future version.
  const encoding = env['RCLONE_CONFIG_SCRAMBLE_ENCODING'] ?? '';
  for (const token of ['Colon', 'Pipe', 'DoubleQuote', 'Asterisk', 'Question', 'LtGt']) {
    assert.ok(encoding.includes(token), `encoding is missing ${token}: ${encoding}`);
  }
  // The env carries the OBSCURED form — rclone treats an env-injected password as already
  // obscured, so the raw passphrase must never appear (CODEBASE.md gotcha).
  assert.equal(env['RCLONE_CONFIG_SCRAMBLE_PASS'], pass);
  assert.notEqual(env['RCLONE_CONFIG_SCRAMBLE_PASS'], 'bridge-pw');
  assert.equal(reveal(env['RCLONE_CONFIG_SCRAMBLE_PASS'] ?? ''), 'bridge-pw');
});

test('baseRemoteEnv refuses a raw (un-obscured) password', () => {
  assert.throws(
    () =>
      baseRemoteEnv('scramble', {
        url: DEFAULT_BRIDGE_URL,
        user: 'admin',
        obscuredPass: 'my raw passphrase',
      }),
    /already obscured/,
  );
});

test('vaultCryptRemoteEnv layers crypt over the base remote at the vault path', () => {
  const env = vaultCryptRemoteEnv('v_abc', {
    baseRemote: 'scramble',
    remotePath: '/vaults/photos/',
    obscuredPassword: obscure('vault-pw'),
    obscuredPassword2: obscure('vault-salt'),
    crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
  });
  assert.equal(env['RCLONE_CONFIG_V_ABC_TYPE'], 'crypt');
  assert.equal(env['RCLONE_CONFIG_V_ABC_REMOTE'], 'scramble:vaults/photos');
  assert.equal(env['RCLONE_CONFIG_V_ABC_FILENAME_ENCRYPTION'], 'standard');
  assert.equal(env['RCLONE_CONFIG_V_ABC_DIRECTORY_NAME_ENCRYPTION'], 'true');
  assert.equal(reveal(env['RCLONE_CONFIG_V_ABC_PASSWORD'] ?? ''), 'vault-pw');
  assert.equal(reveal(env['RCLONE_CONFIG_V_ABC_PASSWORD2'] ?? ''), 'vault-salt');
});

test('a salt-less vault omits PASSWORD2 entirely rather than setting it empty', () => {
  const env = vaultCryptRemoteEnv('v_abc', {
    baseRemote: 'scramble',
    remotePath: 'v',
    obscuredPassword: obscure('pw'),
    crypt: { filenameEncryption: 'off', directoryNameEncryption: false },
  });
  assert.equal('RCLONE_CONFIG_V_ABC_PASSWORD2' in env, false);
  assert.equal(env['RCLONE_CONFIG_V_ABC_FILENAME_ENCRYPTION'], 'off');
  assert.equal(env['RCLONE_CONFIG_V_ABC_DIRECTORY_NAME_ENCRYPTION'], 'false');
});

test('buildVaultRemoteEnv composes the base remote plus one crypt remote per unlocked vault', () => {
  const result = buildVaultRemoteEnv({
    base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: obscure('bridge') },
    vaults: [
      {
        vaultId: '9f1c2d3e-0000-4000-8000-000000000001',
        remotePath: '/vaults/photos',
        encryption: 'passphrase',
        crypt: CRYPT,
        obscuredPassword: obscure('one'),
      },
      {
        vaultId: '9f1c2d3e-0000-4000-8000-000000000002',
        remotePath: 'vaults/docs',
        encryption: 'passphrase',
        crypt: CRYPT,
        obscuredPassword: obscure('two'),
        obscuredPassword2: obscure('two-salt'),
      },
    ],
  });

  assert.equal(result.baseRemote, DEFAULT_BASE_REMOTE_NAME);
  const a = result.remoteNames['9f1c2d3e-0000-4000-8000-000000000001'];
  const b = result.remoteNames['9f1c2d3e-0000-4000-8000-000000000002'];
  assert.equal(a, 'v_9f1c2d3e_0000_4000_8000_000000000001');
  assert.equal(b, 'v_9f1c2d3e_0000_4000_8000_000000000002');

  assert.equal(result.env['RCLONE_CONFIG_SCRAMBLE_TYPE'], 'webdav');
  assert.equal(result.env[`RCLONE_CONFIG_${(a ?? '').toUpperCase()}_TYPE`], 'crypt');
  // Each vault's crypt layer points at the BASE remote, never straight at the bridge URL.
  assert.equal(
    result.env[`RCLONE_CONFIG_${(a ?? '').toUpperCase()}_REMOTE`],
    'scramble:vaults/photos',
  );
  assert.equal(result.env[`RCLONE_CONFIG_${(b ?? '').toUpperCase()}_REMOTE`], 'scramble:vaults/docs');
  assert.equal(vaultFsSpec(a ?? '', 'sub/dir'), `${a ?? ''}:sub/dir`);
  assert.equal(vaultFsSpec(a ?? ''), `${a ?? ''}:`);
});

test('a locked vault simply is not in the env — there is no "present but disabled" state', () => {
  const result = buildVaultRemoteEnv({
    base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: obscure('bridge') },
    vaults: [],
  });
  assert.deepEqual(result.remoteNames, {});
  assert.equal(
    Object.keys(result.env).filter((k) => k.startsWith('RCLONE_CONFIG_V_')).length,
    0,
  );
});

// ── remote-name sanitisation ─────────────────────────────────────────────────

test('remote names are derived deterministically and sanitised to rclone-safe characters', () => {
  assert.equal(remoteNameForVault('9F1C-2D3E'), 'v_9f1c_2d3e');
  assert.equal(remoteNameForVault('a.b:c d'), 'v_a_b_c_d');
  assert.equal(remoteNameForVault('x'), remoteNameForVault('x'));
  // rclone lower-cases env-defined names, so an upper-case id must fold to the same remote.
  assert.equal(remoteNameForVault('ABC'), remoteNameForVault('abc'));
});

test('a Scramble-only vault becomes an alias remote carrying no key material (ADR-0014)', () => {
  const { env, remoteNames } = buildVaultRemoteEnv({
    base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: obscure('bridge') },
    vaults: [{ vaultId: 'abc', remotePath: 'vaults/photos', encryption: 'scramble' }],
  });
  const name = remoteNames['abc'];
  assert.equal(name, 'v_abc');
  assert.equal(env['RCLONE_CONFIG_V_ABC_TYPE'], 'alias');
  assert.equal(env['RCLONE_CONFIG_V_ABC_REMOTE'], 'scramble:vaults/photos');
  // The whole point of the separate variant: there is no password to be written, so none can be.
  for (const key of Object.keys(env)) {
    if (!key.startsWith('RCLONE_CONFIG_V_ABC_')) continue;
    assert.ok(
      !/PASSWORD|PASS$/.test(key),
      `a vault with no client-side layer must define no password (${key})`,
    );
  }
});

test('a Scramble-only vault at the account ROOT composes to a bare base remote', () => {
  // The one composition the nested case cannot prove: `joinRemotePath` yields `scramble:` with no
  // path, and an alias onto that must still address the account root rather than becoming invalid.
  const { env } = buildVaultRemoteEnv({
    base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: obscure('bridge') },
    vaults: [{ vaultId: 'root', remotePath: '', encryption: 'scramble' }],
  });
  assert.equal(env['RCLONE_CONFIG_V_ROOT_TYPE'], 'alias');
  assert.equal(env['RCLONE_CONFIG_V_ROOT_REMOTE'], 'scramble:');
});

test('plain and crypt vaults coexist in one environment', () => {
  const { env } = buildVaultRemoteEnv({
    base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: obscure('bridge') },
    vaults: [
      { vaultId: 'plain', remotePath: 'a', encryption: 'scramble' },
      {
        vaultId: 'secret',
        remotePath: 'b',
        encryption: 'passphrase',
        crypt: CRYPT,
        obscuredPassword: obscure('pw'),
      },
    ],
  });
  assert.equal(env['RCLONE_CONFIG_V_PLAIN_TYPE'], 'alias');
  assert.equal(env['RCLONE_CONFIG_V_SECRET_TYPE'], 'crypt');
  assert.equal('RCLONE_CONFIG_V_PLAIN_PASSWORD' in env, false);
  assert.ok(env['RCLONE_CONFIG_V_SECRET_PASSWORD']);
});

test('two vault ids that normalise to the same remote name are refused, not silently merged', () => {
  assert.throws(
    () =>
      buildVaultRemoteEnv({
        base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: obscure('bridge') },
        vaults: [
          { vaultId: 'ab-cd', remotePath: 'a', encryption: 'passphrase', crypt: CRYPT, obscuredPassword: obscure('1') },
          { vaultId: 'ab_cd', remotePath: 'b', encryption: 'passphrase', crypt: CRYPT, obscuredPassword: obscure('2') },
        ],
      }),
    /collision/,
  );
});

test('a duplicated vault id is refused', () => {
  assert.throws(
    () =>
      buildVaultRemoteEnv({
        base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: obscure('bridge') },
        vaults: [
          { vaultId: 'same', remotePath: 'a', encryption: 'passphrase', crypt: CRYPT, obscuredPassword: obscure('1') },
          { vaultId: 'same', remotePath: 'b', encryption: 'passphrase', crypt: CRYPT, obscuredPassword: obscure('2') },
        ],
      }),
    /Duplicate vault id/,
  );
});

test('an invalid base remote name is rejected before any env is built', () => {
  assert.throws(
    () =>
      buildVaultRemoteEnv({
        base: {
          name: 'Base-Remote',
          url: DEFAULT_BRIDGE_URL,
          user: 'admin',
          obscuredPass: obscure('b'),
        },
        vaults: [],
      }),
    /Invalid rclone remote name/,
  );
});

// ── remote path handling ─────────────────────────────────────────────────────

test('remote paths are normalised, and rclone syntax inside one is rejected', () => {
  assert.equal(normaliseRemotePath('/a//b/'), 'a/b');
  assert.equal(normaliseRemotePath('./a/./b'), 'a/b');
  assert.equal(normaliseRemotePath('/'), '');
  assert.equal(joinRemotePath('scramble', ''), 'scramble:');
  assert.throws(() => normaliseRemotePath('a/../..'), /escape the vault root/);
  assert.throws(() => normaliseRemotePath('other:path'), /redefine the backend/);
  assert.throws(() => normaliseRemotePath('a,password=x'), /redefine the backend/);
  assert.throws(() => normaliseRemotePath('a\\b'), /'\/'-separated/);
});

// ── bridge argv + URL helpers ────────────────────────────────────────────────

test('buildBridgeArgs pins loopback, basic auth, and never carries a password', () => {
  const args = buildBridgeArgs({ port: 1902, username: 'admin' });
  assert.deepEqual(args, [
    'webdav',
    '--host',
    '127.0.0.1',
    '-p',
    '1902',
    '-u',
    'admin',
    '--auth-mode',
    'basic',
  ]);
  // The password reaches the child through the environment precisely because argv is
  // world-readable via /proc/<pid>/cmdline.
  assert.equal(
    args.some((a) => /pass/i.test(a)),
    false,
  );
});

test('buildBridgeArgs refuses a non-loopback host and a bad port', () => {
  assert.throws(() => buildBridgeArgs({ host: '0.0.0.0' }), /loopback only/);
  assert.throws(() => buildBridgeArgs({ host: '192.168.1.10' }), /loopback only/);
  assert.throws(() => buildBridgeArgs({ port: 0 }), /Invalid bridge port/);
  assert.throws(() => buildBridgeArgs({ port: 70_000 }), /Invalid bridge port/);
  assert.doesNotThrow(() => assertLoopbackBindHost('127.0.0.1'));
});

test('extraArgs cannot smuggle in a flag the supervisor owns', () => {
  assert.throws(() => buildBridgeArgs({ extraArgs: ['--https'] }), /managed by BridgeSupervisor/);
  assert.throws(() => buildBridgeArgs({ extraArgs: ['--host=0.0.0.0'] }), /managed by/);
  assert.deepEqual(buildBridgeArgs({ extraArgs: ['-v'] }).slice(-1), ['-v']);
});

test('optional bridge flags map to the real scramble-cli spelling', () => {
  assert.equal(buildBridgeArgs({ cache: false }).includes('--no-cache'), true);
  assert.equal(buildBridgeArgs({ cache: true }).includes('--no-cache'), false);
  assert.equal(buildBridgeArgs({ verbose: true }).includes('-v'), true);
});

test('bridgeUrl brackets an IPv6 literal', () => {
  assert.equal(bridgeUrl('127.0.0.1', 1900), 'http://127.0.0.1:1900/');
  assert.equal(bridgeUrl('::1', 1900), 'http://[::1]:1900/');
});

test('parseBridgeServingUrl accepts the real startup line and ignores a spoofed host', () => {
  assert.equal(
    parseBridgeServingUrl('Starting WebDAV server on http://127.0.0.1:1903'),
    'http://127.0.0.1:1903',
  );
  assert.equal(parseBridgeServingUrl('Starting WebDAV server on http://evil.example/'), null);
  assert.equal(parseBridgeServingUrl('WebDAV server is running. Press Ctrl+C to stop.'), null);
});

test('classifyBridgeLogLine recognises the two non-restartable startup failures', () => {
  assert.equal(
    classifyBridgeLogLine('Not logged in. Use "scramble-cli login" first.'),
    'logged-out',
  );
  assert.equal(classifyBridgeLogLine('Error: No WebDAV password provided.'), 'no-password');
  assert.equal(classifyBridgeLogLine('WebDAV server is running.'), null);
});

test('classifyBridgeLogLine recognises a stale session key as logged-out, mid-run and not just at startup', () => {
  // Verified live 2026-08-23: PROPFIND/GET answer with an empty-body 500 (no signal to classify on
  // there at all), but the bridge child logs this on stderr for *every* failed request while it
  // keeps running — never exits, never stops answering OPTIONS. Only the log line carries the signal.
  assert.equal(
    classifyBridgeLogLine('Handle propfind request failed Error: SessionKeyNotValid'),
    'logged-out',
  );
  assert.equal(
    classifyBridgeLogLine('Failed to refresh daily upload quota info Error: SessionKeyNotValid'),
    'logged-out',
  );
  assert.equal(classifyBridgeLogLine('Handle get request failed Error: SessionKeyNotValid'), 'logged-out');
});

// ── health probe: the 401-vs-crash distinction ───────────────────────────────

test('probeBridge treats an authenticated 207 as healthy and sends basic auth', async () => {
  let seenAuth: string | undefined;
  let seenMethod: string | undefined;
  let seenUrl = '';
  const probe = await probeBridge({
    url: 'http://127.0.0.1:1900',
    user: 'admin',
    password: 'pw',
    fetchImpl: fakeFetch((url, init) => {
      seenUrl = url;
      seenMethod = init?.method;
      seenAuth = new Headers(init?.headers).get('authorization') ?? undefined;
      return new Response('<D:multistatus/>', { status: 207 });
    }),
  });
  assert.deepEqual(probe, { kind: 'ok', status: 207 });
  assert.equal(seenUrl, 'http://127.0.0.1:1900/');
  assert.equal(seenMethod, 'PROPFIND');
  assert.equal(seenAuth, `Basic ${Buffer.from('admin:pw').toString('base64')}`);
});

test('probeBridge: 401 is auth-failed, NOT a crash', async () => {
  const probe = await probeBridge({
    url: DEFAULT_BRIDGE_URL,
    user: 'admin',
    password: 'wrong',
    fetchImpl: fakeFetch(
      () =>
        new Response('Unauthorized', {
          status: 401,
          headers: { 'www-authenticate': 'Basic realm="Default realm"' },
        }),
    ),
  });
  assert.equal(probe.kind, 'auth-failed');
  assert.equal(probe.status, 401);
  assert.equal(verdictForProbe(probe).restartWorthwhile, false);
});

test('probeBridge: a connection refusal is unreachable, and restarting IS the answer', async () => {
  const probe = await probeBridge({
    url: DEFAULT_BRIDGE_URL,
    user: 'admin',
    password: 'pw',
    fetchImpl: throwingFetch(connRefused()),
  });
  assert.equal(probe.kind, 'unreachable');
  assert.equal(probe.status, 0);
  assert.match(probe.detail, /ECONNREFUSED/);
  assert.deepEqual(verdictForProbe(probe), {
    condition: 'unreachable',
    restartWorthwhile: true,
  });
});

/**
 * Regression for a live false alarm (2026-07-27): the dashboard showed "Scramble bridge is
 * unreachable: no response within 5000ms" while the bridge was moving 8.6 MiB/s, because a
 * `PROPFIND` queues behind the transfers on the one core ADR-0011 says everything runs on. Two such
 * probes in a row (`unhealthyThreshold` is 2) would have restarted a working bridge mid-sync,
 * aborting live transfers and throwing away the daily upload quota they had already spent.
 *
 * The disambiguator is whether anything is transferring — the same silence means opposite things
 * from a busy bridge and an idle one — so `verdictForProbe` takes it as an argument and the timeout
 * is kept as its own probe kind rather than being folded into `unreachable`.
 */
test('probeBridge: a timeout is its own kind, and only a BUSY bridge is forgiven for it', async () => {
  const probe = await probeBridge({
    url: DEFAULT_BRIDGE_URL,
    user: 'admin',
    password: 'pw',
    timeoutMs: 10,
    fetchImpl: throwingFetch(Object.assign(new Error('timed out'), { name: 'TimeoutError' })),
  });

  assert.equal(probe.kind, 'timeout', 'a timeout must be distinguishable from a dead socket');
  assert.equal(probe.status, 0);

  // Transferring: working, just flat out. Restarting would abort the transfer in flight.
  assert.deepEqual(verdictForProbe(probe, true), {
    condition: 'saturated',
    restartWorthwhile: false,
  });

  // Idle: nothing is competing for the core, so silence really does mean wedged.
  assert.deepEqual(verdictForProbe(probe, false), {
    condition: 'unreachable',
    restartWorthwhile: true,
  });
  assert.deepEqual(
    verdictForProbe(probe),
    { condition: 'unreachable', restartWorthwhile: true },
    'the default must stay the old behaviour — no busy signal, no forgiveness',
  );
});

test('probeBridge: a refusal is NOT forgiven even while transferring', async () => {
  const probe = await probeBridge({
    url: DEFAULT_BRIDGE_URL,
    user: 'admin',
    password: 'pw',
    fetchImpl: throwingFetch(connRefused()),
  });
  // A dead socket is dead whether or not a job thinks it is running — this is the case the
  // saturation allowance must never swallow, or a crashed bridge would never be restarted.
  assert.equal(probe.kind, 'unreachable');
  assert.deepEqual(verdictForProbe(probe, true), {
    condition: 'unreachable',
    restartWorthwhile: true,
  });
});

test('probeBridge: a logged-out body outranks the status code', async () => {
  const probe = await probeBridge({
    url: DEFAULT_BRIDGE_URL,
    user: 'admin',
    password: 'pw',
    fetchImpl: fakeFetch(
      () => new Response('Not logged in. Use "scramble-cli login" first.', { status: 401 }),
    ),
  });
  assert.equal(probe.kind, 'logged-out');
  assert.equal(verdictForProbe(probe).restartWorthwhile, false);
  assert.equal(verdictForProbe(probe).condition, 'logged-out');
});

test('probeBridge: 5xx is degraded (tolerated), 418 is unexpected', async () => {
  const five = await probeBridge({
    url: DEFAULT_BRIDGE_URL,
    user: 'admin',
    password: 'pw',
    fetchImpl: fakeFetch(() => new Response('boom', { status: 502 })),
  });
  assert.equal(five.kind, 'server-error');
  assert.equal(verdictForProbe(five).condition, 'degraded');

  const odd = await probeBridge({
    url: DEFAULT_BRIDGE_URL,
    user: 'admin',
    password: 'pw',
    fetchImpl: fakeFetch(() => new Response('?', { status: 418 })),
  });
  assert.equal(odd.kind, 'unexpected');
});

test('probeBridge never throws, and never leaks the password into its result', async () => {
  const secret = 'S3NTINEL-probe-password';
  const probes = await Promise.all([
    probeBridge({
      url: DEFAULT_BRIDGE_URL,
      user: 'admin',
      password: secret,
      fetchImpl: throwingFetch(new Error(`kaboom while sending ${'x'.repeat(10)}`)),
    }),
    probeBridge({
      url: DEFAULT_BRIDGE_URL,
      user: 'admin',
      password: secret,
      fetchImpl: fakeFetch(() => new Response('Unauthorized', { status: 401 })),
    }),
  ]);
  for (const probe of probes) {
    assert.equal(JSON.stringify(probe).includes(secret), false);
  }
});

// ── supervisor: no secret ever reaches a log line ────────────────────────────

test('nothing the supervisor exposes ever contains the bridge password', async () => {
  const secret = 'S3NTINEL-bridge-password-never-log-me';
  const secrets = new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: secret });
  let sawAuthHeader = false;
  const sup = new BridgeSupervisor({
    secrets,
    port: 1911,
    fetchImpl: fakeFetch((_url, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      // Prove the password really is in play — otherwise this test passes vacuously.
      sawAuthHeader = auth.includes(Buffer.from(`admin:${secret}`).toString('base64'));
      return new Response('Unauthorized', { status: 401 });
    }),
  });

  const seen: string[] = [];
  sup.on('log', (e) => seen.push(JSON.stringify(e)));
  sup.on('state', (s) => seen.push(JSON.stringify(s)));
  sup.on('exit', (e) => seen.push(JSON.stringify(e)));
  sup.on('ready', (e) => seen.push(JSON.stringify(e)));
  sup.on('auth-failed', (e) => seen.push(JSON.stringify(e)));
  sup.on('logged-out', (e) => seen.push(JSON.stringify(e)));
  sup.on('crash-loop', (e) => seen.push(JSON.stringify(e)));

  const probe = await sup.probeOnce();
  seen.push(JSON.stringify(probe));
  seen.push(inspect(sup, { depth: 5 }));
  seen.push(JSON.stringify(sup.status()));
  seen.push(redactToString(sup.status()));

  assert.equal(sawAuthHeader, false, 'probeOnce must be a no-op before start()');
  for (const line of seen) assert.equal(line.includes(secret), false, `leaked in: ${line}`);
});

test('the rclone env is fully redacted before it can reach a log line', () => {
  const bridgePw = obscure('S3NTINEL-bridge');
  const vaultPw = obscure('S3NTINEL-vault');
  const vaultSalt = obscure('S3NTINEL-salt');
  const { env } = buildVaultRemoteEnv({
    base: { url: DEFAULT_BRIDGE_URL, user: 'admin', obscuredPass: bridgePw },
    vaults: [
      {
        vaultId: 'abc',
        remotePath: 'v',
        encryption: 'passphrase',
        crypt: CRYPT,
        obscuredPassword: vaultPw,
        obscuredPassword2: vaultSalt,
      },
    ],
  });

  const rendered = redactToString(env);
  for (const secret of [bridgePw, vaultPw, vaultSalt]) {
    assert.equal(rendered.includes(secret), false, 'an obscured password survived redaction');
  }
  assert.equal(rendered.includes(REDACTED), true);
  // Non-secret keys stay legible, or the redacted form is useless for debugging.
  assert.equal(rendered.includes('webdav'), true);
  assert.equal(rendered.includes('scramble:v'), true);

  // Belt and braces: every value that IS a password must be under a key redact() catches.
  for (const [key, value] of Object.entries(env)) {
    if ([bridgePw, vaultPw, vaultSalt].includes(value)) {
      assert.match(key, /_PASS(WORD2?)?$/, `${key} holds a secret but is not a redacted key`);
    }
  }
});

// ── supervisor lifecycle against a fake `scramble-cli` ────────────────────────

/**
 * A stand-in for the real binary. It ignores argv (the supervisor always passes the real flags)
 * and reproduces the exact stdout the live 0.0.13 binary prints — that is what the log-line
 * classifier keys on.
 */
function fakeScrambleCli(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'lowscramble-bridge-'));
  const file = join(dir, 'fake-scramble-cli.mjs');
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

const ALIVE = `
console.log('Starting WebDAV server on http://127.0.0.1:1911');
console.log('WebDAV server is running. Press Ctrl+C to stop.');
setInterval(() => {}, 1000);
`;

// Deliberately no `process.exit(0)`: when stdout is a pipe, Node's writes are asynchronous and
// an immediate exit can truncate the line the classifier keys on. Falling off the end of the
// script exits with 0 *after* the pipe is flushed. (The same race exists for the real binary; if
// the line is ever lost, the supervisor degrades to ordinary backoff and the crash-loop breaker
// stops it after 5 failures — noisier than `logged-out`, but still safe.)
const LOGGED_OUT = `
console.log('Not logged in. Use "scramble-cli login" first.');
`;

test(
  'a 401 from a live bridge does NOT restart it (no restart storm)',
  { skip: IS_WINDOWS ? 'POSIX shebang fake binary' : false },
  async () => {
    const sup = new BridgeSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      binary: fakeScrambleCli(ALIVE),
      port: 1911,
      healthCheckGraceMs: 20,
      healthCheckIntervalMs: 20,
      probeTimeoutMs: 200,
      fetchImpl: fakeFetch(() => new Response('Unauthorized', { status: 401 })),
    });
    const authEvents: number[] = [];
    const exits: unknown[] = [];
    sup.on('auth-failed', (e) => authEvents.push(e.status));
    sup.on('exit', (e) => exits.push(e));

    try {
      await sup.start();
      await waitFor(() => sup.condition === 'auth-failed', 'condition auth-failed');
      // Several probe intervals must pass without the supervisor touching the process.
      await delay(200);

      assert.equal(sup.condition, 'auth-failed');
      assert.equal(sup.isRunning, true, 'the bridge must be left running — 401 is not a crash');
      assert.deepEqual(exits, [], 'no restart may have happened');
      assert.equal(sup.process?.failureCount, 0);
      assert.deepEqual(authEvents, [401], 'the auth-failed event fires once, not once per probe');

      const status = sup.status();
      assert.equal(status.healthy, false);
      assert.equal(status.running, true);
      assert.equal(status.restarts, 0);
      assert.match(status.lastError ?? '', /401/);
    } finally {
      await sup.stop();
    }
  },
);

test(
  'an unreachable bridge IS restarted, and reports ready once it answers',
  { skip: IS_WINDOWS ? 'POSIX shebang fake binary' : false },
  async () => {
    let refuse = true;
    const sup = new BridgeSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      binary: fakeScrambleCli(ALIVE),
      port: 1911,
      healthCheckGraceMs: 20,
      healthCheckIntervalMs: 20,
      probeTimeoutMs: 200,
      stopGraceMs: 1_000,
      fetchImpl: (async () => {
        if (refuse) throw connRefused();
        return new Response('<D:multistatus/>', { status: 207 });
      }) as unknown as typeof fetch,
    });
    const exits: { expected: boolean }[] = [];
    let ready = 0;
    sup.on('exit', (e) => exits.push(e));
    sup.on('ready', () => (ready += 1));

    try {
      await sup.start();
      await waitFor(() => sup.condition === 'unreachable', 'condition unreachable');
      // The default unhealthyThreshold is 2 probes, then SupervisedProcess kills and respawns.
      await waitFor(() => exits.length > 0, 'the wedged bridge to be replaced');
      assert.equal(exits[0]?.expected, false);

      refuse = false;
      await waitFor(() => sup.condition === 'healthy', 'recovery to healthy');
      assert.equal(ready >= 1, true);
      assert.equal(sup.status().healthy, true);
      assert.equal(sup.status().lastError, undefined);
    } finally {
      await sup.stop();
    }
  },
);

test(
  'a bridge with no Scramble session reports logged-out and is not restarted',
  { skip: IS_WINDOWS ? 'POSIX shebang fake binary' : false },
  async () => {
    const sup = new BridgeSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      binary: fakeScrambleCli(LOGGED_OUT),
      port: 1911,
      // A REALISTIC grace, unlike the two tests above. With a 20 ms grace the health check kills
      // the child mid-startup — before it can print why it is refusing to run — and the failure
      // is misreported as `unreachable` with an endless restart cycle. That is a genuine property
      // of the design, not a test artifact: `healthCheckGraceMs` must exceed the binary's startup
      // time, which is why the production default is 3_000 ms.
      healthCheckGraceMs: 1_500,
      healthCheckIntervalMs: 500,
      probeTimeoutMs: 100,
      // Any probe would answer "unreachable"; the log line must win before that matters.
      fetchImpl: throwingFetch(connRefused()),
    });
    const loggedOut: string[] = [];
    sup.on('logged-out', (e) => loggedOut.push(e.detail));

    try {
      await sup.start();
      await waitFor(() => loggedOut.length > 0, 'the logged-out event');
      // Comfortably longer than the 500 ms first backoff delay: if the restart machinery were
      // still armed, a second child would have spawned (and printed, and exited) by now.
      await delay(1_200);

      assert.equal(sup.condition, 'logged-out');
      assert.equal(sup.isRunning, false);
      assert.equal(loggedOut.length, 1, 'reported once, not once per restart attempt');
      assert.match(sup.status().lastError ?? '', /Not logged in/);
      assert.equal(sup.status().healthy, false);
    } finally {
      await sup.stop();
    }
  },
);

const SESSION_EXPIRES_MIDRUN = `
console.log('Starting WebDAV server on http://127.0.0.1:1911');
console.log('WebDAV server is running. Press Ctrl+C to stop.');
setTimeout(() => {
  console.error('Handle propfind request failed Error: SessionKeyNotValid');
}, 150);
setInterval(() => {}, 1000);
`;

test(
  'a session key that goes stale mid-run is not clobbered by an in-flight probe (regression, 2026-08-23)',
  { skip: IS_WINDOWS ? 'POSIX shebang fake binary' : false },
  async () => {
    const sup = new BridgeSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      binary: fakeScrambleCli(SESSION_EXPIRES_MIDRUN),
      port: 1911,
      healthCheckGraceMs: 20,
      healthCheckIntervalMs: 2_000,
      probeTimeoutMs: 5_000,
      // Slow and unhealthy: resolves well AFTER the mid-run stderr line below has already moved
      // the condition to `logged-out`, with a status that would map to `degraded` if it were ever
      // allowed to apply. The real incident (2026-08-23): PROPFIND/GET answered an empty-body 500
      // while the bridge kept running; a probe queues behind real traffic on the bridge's one core
      // (ADR-0011), so an in-flight probe outliving a fresh stderr line is not a corner case.
      fetchImpl: (async () => {
        await delay(400);
        return new Response('', { status: 500 });
      }) as unknown as typeof fetch,
    });
    const loggedOut: string[] = [];
    sup.on('logged-out', (e) => loggedOut.push(e.detail));

    try {
      await sup.start();
      await waitFor(() => sup.condition === 'logged-out', 'condition logged-out from the mid-run stderr line');
      // The slow probe above is in flight right now — started during the healthy-looking grace
      // window, resolving only after the stderr line already flipped the condition. Wait past when
      // it resolves (400ms) and confirm it did not undo the classification.
      await delay(700);

      assert.equal(sup.condition, 'logged-out', 'an in-flight probe must not clobber a live logged-out signal');
      assert.equal(sup.isRunning, false);
      assert.equal(loggedOut.length, 1, 'reported once, not once per probe race');
      assert.match(sup.status().lastError ?? '', /SessionKeyNotValid/);
      assert.equal(sup.status().healthy, false);
    } finally {
      await sup.stop();
    }
  },
);

test('start() refuses to spawn a bridge with no stored password', async () => {
  const sup = new BridgeSupervisor({ secrets: new FakeSecretStore(), port: 1911 });
  await assert.rejects(() => sup.start(), BridgePasswordMissingError);
  assert.equal(sup.isRunning, false);
  assert.equal(sup.condition, 'stopped');
});

/**
 * A fake `scramble-cli` that dumps its own `HOME`/`USERPROFILE` (and one unrelated var, to prove
 * pass-through) to a file, then behaves like {@link ALIVE} so the supervisor is satisfied.
 */
function fakeScrambleCliDumpingEnv(dumpFile: string): string {
  // fakeScrambleCli writes an .mjs file — an ES module, where `require` does not exist.
  return fakeScrambleCli(`
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify({
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  MARKER: process.env.LOWSCRAMBLE_TEST_MARKER,
}));
${ALIVE}
`);
}

test(
  // ADR-0011: the ONLY thing that keeps a GUI-owned daemon's bridge from sharing client state with
  // a user's manual bridge/mount is this env override. session.test.ts pins the identical logic on
  // ScrambleSession's side; this is the bridge's twin, and the more critical of the two — the
  // bridge is the process that actually holds the WebDAV password and reads the on-disk session.
  'stateHome overrides BOTH HOME and USERPROFILE in the spawned bridge, dropping the inherited ones',
  { skip: IS_WINDOWS ? 'POSIX shebang fake binary' : false },
  async () => {
    const dumpDir = mkdtempSync(join(tmpdir(), 'lowscramble-bridge-env-'));
    const dumpFile = join(dumpDir, 'env.json');
    const sup = new BridgeSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      binary: fakeScrambleCliDumpingEnv(dumpFile),
      port: 1912,
      stateHome: '/isolated/scramble-home',
      baseEnv: { HOME: '/home/real', USERPROFILE: 'C:\\Users\\real', LOWSCRAMBLE_TEST_MARKER: 'present' },
    });
    try {
      await sup.start();
      await waitFor(() => existsSync(dumpFile), 'the fake binary to have written its env dump');
      const seen = JSON.parse(readFileSync(dumpFile, 'utf8')) as Record<string, string | undefined>;
      assert.equal(seen['HOME'], '/isolated/scramble-home');
      assert.equal(seen['USERPROFILE'], '/isolated/scramble-home');
      assert.equal(seen['MARKER'], 'present', 'an unrelated var must still pass through');
    } finally {
      await sup.stop();
    }
  },
);

test(
  'without stateHome, the spawned bridge inherits HOME/USERPROFILE unchanged (no accidental isolation)',
  { skip: IS_WINDOWS ? 'POSIX shebang fake binary' : false },
  async () => {
    const dumpDir = mkdtempSync(join(tmpdir(), 'lowscramble-bridge-env-'));
    const dumpFile = join(dumpDir, 'env.json');
    const sup = new BridgeSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      binary: fakeScrambleCliDumpingEnv(dumpFile),
      port: 1913,
      baseEnv: { HOME: '/home/real', USERPROFILE: 'C:\\Users\\real' },
    });
    try {
      await sup.start();
      await waitFor(() => existsSync(dumpFile), 'the fake binary to have written its env dump');
      const seen = JSON.parse(readFileSync(dumpFile, 'utf8')) as Record<string, string | undefined>;
      assert.equal(seen['HOME'], '/home/real');
      assert.equal(seen['USERPROFILE'], 'C:\\Users\\real');
    } finally {
      await sup.stop();
    }
  },
);

test('the supervisor refuses a non-loopback bind at construction time', () => {
  assert.throws(
    () => new BridgeSupervisor({ secrets: new FakeSecretStore(), host: '0.0.0.0' }),
    /loopback only/,
  );
});

test('BRIDGE_PASSWORD_ENV is the variable the real binary reads', () => {
  // Documented here because it is the whole reason the password never reaches argv or a file.
  assert.equal(BRIDGE_PASSWORD_ENV, 'SCRAMBLE_WEBDAV_PASSWORD');
  const conditions: BridgeCondition[] = ['stopped', 'healthy', 'auth-failed', 'logged-out'];
  assert.equal(conditions.length, 4);
});
