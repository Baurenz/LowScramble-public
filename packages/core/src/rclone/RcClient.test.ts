import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { RcClient, RcError } from './RcClient.js';
import { REDACTED, redact, redactToString } from './redact.js';
import { assertObscured, looksObscured, obscure, reveal } from './obscure.js';
import {
  assertValidRemoteName,
  buildRcloneEnv,
  buildRemoteEnv,
  cryptRemote,
  rcloneEnvKey,
  remoteNameForVault,
  webdavRemote,
} from './env.js';
import {
  RcloneDaemon,
  assertLoopbackHost,
  buildRcdArgs,
  parseRcServingUrl,
} from './RcloneDaemon.js';
import type { CryptOptions } from '../vaults/types.js';

const CRYPT: CryptOptions = { filenameEncryption: 'standard', directoryNameEncryption: true };

function hasRclone(): boolean {
  try {
    execFileSync('rclone', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const RCLONE_AVAILABLE = hasRclone();

// ── obscure ──────────────────────────────────────────────────────────────────

test('obscure/reveal round-trips and never repeats a ciphertext', () => {
  const pass = 'correct horse battery staple';
  const a = obscure(pass);
  const b = obscure(pass);
  assert.notEqual(a, b, 'a random IV must make every obscuring unique');
  assert.equal(reveal(a), pass);
  assert.equal(reveal(b), pass);
  assert.equal(reveal(obscure('')), '');
  assert.equal(reveal(obscure('ünïcøde ✓ 🔐')), 'ünïcøde ✓ 🔐');
});

test('reveal rejects a value too short to hold an IV', () => {
  assert.throws(() => reveal('AAAA'), /too short/);
});

test('looksObscured catches the clearly-raw cases the CODEBASE.md gotcha is about', () => {
  assert.equal(looksObscured(obscure('anything')), true);
  assert.equal(looksObscured('my passphrase with spaces'), false);
  assert.equal(looksObscured('p@ssw0rd!'), false);
  assert.equal(looksObscured('short'), false);
  assert.throws(() => assertObscured('raw pass', 'vault password'), /already obscured/);
});

test(
  'our obscure() is byte-compatible with the real rclone binary',
  { skip: RCLONE_AVAILABLE ? false : 'rclone not installed' },
  () => {
    const secret = 'lowscramble-round-trip';
    // The `--` matters and is not cosmetic: an obscured value is base64URL, so ~1 in 64 of them
    // starts with `-` and rclone's flag parser then rejects it with
    // `unknown shorthand flag: 'X' in -Xy…` (reproduced live, 5 failures in 300 attempts,
    // 2026-07-22). Without the separator this test is flaky — and any *production* code shelling
    // out to `rclone obscure`/`reveal` would be too, which is one more reason the daemon does the
    // encoding in-process instead.
    const revealedByRclone = execFileSync('rclone', ['reveal', '--', obscure(secret)], {
      encoding: 'utf8',
    }).trim();
    assert.equal(revealedByRclone, secret);
    // …and we can read what rclone wrote.
    const obscuredByRclone = execFileSync('rclone', ['obscure', '--', secret], {
      encoding: 'utf8',
    }).trim();
    assert.equal(reveal(obscuredByRclone), secret);
  },
);

// ── redaction ────────────────────────────────────────────────────────────────

test('redact() removes secret-ish keys at every depth', () => {
  const input = {
    srcFs: 'v_abc:photos',
    password: 'obscured-value',
    password2: 'obscured-salt',
    RCLONE_CONFIG_V1_PASSWORD: 'obscured',
    nested: { authorization: 'Basic abc', token: 't', harmless: 'keep me' },
    list: [{ pass: 'x' }, 'plain'],
  };
  const out = redact(input) as Record<string, unknown>;
  assert.equal(out['srcFs'], 'v_abc:photos');
  assert.equal(out['password'], REDACTED);
  assert.equal(out['password2'], REDACTED);
  assert.equal(out['RCLONE_CONFIG_V1_PASSWORD'], REDACTED);
  const nested = out['nested'] as Record<string, unknown>;
  assert.equal(nested['authorization'], REDACTED);
  assert.equal(nested['token'], REDACTED);
  assert.equal(nested['harmless'], 'keep me');
  const serialised = redactToString(input);
  assert.ok(!serialised.includes('obscured-value'));
  assert.ok(!serialised.includes('Basic abc'));
});

test('redact() scrubs passwords embedded in an rclone connection string', () => {
  const out = redact(':crypt,password=SUPERSECRETVALUE,remote=base:/vaults/photos') as string;
  assert.ok(!out.includes('SUPERSECRETVALUE'));
  assert.ok(out.includes('remote=base:/vaults/photos'), 'non-secret options stay debuggable');
});

test('redact() applies the scrub transform to every string BEFORE it is truncated', () => {
  // Regression: redactString caps a string at 512 chars. A registered secret straddling that
  // boundary would be cut in half and slip past a scrub that ran only on the truncated output. The
  // transform lets the caller (the daemon logger) scrub each value first, so no partial prefix of a
  // long secret can survive the cap.
  const secret = 'S3cretBridgePasswordAbCdEf0123456789';
  const line = `${'x'.repeat(500)}${secret}${'y'.repeat(200)}`; // secret starts at offset 500
  const scrubbed = redact(line, 0, undefined, (s) => s.split(secret).join(REDACTED)) as string;
  assert.ok(!scrubbed.includes(secret), 'the full secret survived');
  assert.ok(!scrubbed.includes(secret.slice(0, 13)), 'a partial prefix of the secret survived');
  assert.ok(scrubbed.includes(REDACTED));
});

test('redact() survives cycles, byte arrays and deep nesting', () => {
  const cyclic: Record<string, unknown> = { name: 'x' };
  cyclic['self'] = cyclic;
  assert.equal((redact(cyclic) as Record<string, unknown>)['self'], '[circular]');
  assert.equal(redact(Buffer.from('key material')), '[bytes:12]');
  let deep: unknown = 'leaf';
  for (let i = 0; i < 20; i++) deep = { deep };
  assert.doesNotThrow(() => redactToString(deep));
});

// ── env / remote construction (pure) ─────────────────────────────────────────

test('rcloneEnvKey follows rclone RCLONE_CONFIG_<REMOTE>_<OPTION> naming', () => {
  assert.equal(rcloneEnvKey('base', 'type'), 'RCLONE_CONFIG_BASE_TYPE');
  assert.equal(
    rcloneEnvKey('v_1', 'filename-encryption'),
    'RCLONE_CONFIG_V_1_FILENAME_ENCRYPTION',
  );
});

test('remote names are restricted so the env-var mapping stays unambiguous', () => {
  // rclone lower-cases env-defined remote names in config/listremotes (verified live), so an
  // upper-case or dashed name could silently alias another remote.
  assert.throws(() => assertValidRemoteName('Vault-1'), /Invalid rclone remote name/);
  assert.throws(() => assertValidRemoteName('has:colon'), /Invalid rclone remote name/);
  assert.throws(() => assertValidRemoteName(''), /Invalid rclone remote name/);
  assert.doesNotThrow(() => assertValidRemoteName('v_9d3f_4a'));

  const id = '9D3F4A21-0000-4bbb-8888-ABCDEF012345';
  assert.equal(remoteNameForVault(id), 'v_9d3f4a21_0000_4bbb_8888_abcdef012345');
});

test('buildRemoteEnv flattens webdav + crypt definitions', () => {
  const pass = obscure('bridge-pw');
  const vaultPass = obscure('vault-pw');
  const env = buildRemoteEnv({
    base: webdavRemote({ url: 'http://127.0.0.1:1900/', user: 'admin', obscuredPass: pass }),
    v_1: cryptRemote({ remote: 'base:/vaults/photos', obscuredPassword: vaultPass, crypt: CRYPT }),
  });

  assert.equal(env['RCLONE_CONFIG_BASE_TYPE'], 'webdav');
  assert.equal(env['RCLONE_CONFIG_BASE_URL'], 'http://127.0.0.1:1900/');
  assert.equal(env['RCLONE_CONFIG_BASE_USER'], 'admin');
  assert.equal(env['RCLONE_CONFIG_BASE_PASS'], pass);
  assert.equal(env['RCLONE_CONFIG_V_1_TYPE'], 'crypt');
  assert.equal(env['RCLONE_CONFIG_V_1_REMOTE'], 'base:/vaults/photos');
  assert.equal(env['RCLONE_CONFIG_V_1_PASSWORD'], vaultPass);
  assert.equal(env['RCLONE_CONFIG_V_1_FILENAME_ENCRYPTION'], 'standard');
  assert.equal(env['RCLONE_CONFIG_V_1_DIRECTORY_NAME_ENCRYPTION'], 'true');
  assert.equal(env['RCLONE_CONFIG_V_1_PASSWORD2'], undefined);
});

test('remote builders refuse a raw (un-obscured) password', () => {
  assert.throws(
    () =>
      cryptRemote({ remote: 'base:/x', obscuredPassword: 'my raw passphrase', crypt: CRYPT }),
    /already obscured/,
  );
  assert.throws(
    () => webdavRemote({ url: 'http://127.0.0.1:1900/', user: 'admin', obscuredPass: 'pw!' }),
    /already obscured/,
  );
});

test('buildRcloneEnv drops every inherited RCLONE_* variable', () => {
  const base = {
    PATH: '/usr/bin',
    HOME: '/home/lowry',
    RCLONE_CONFIG: '/home/lowry/.config/rclone/rclone.conf',
    RCLONE_CONFIG_BASE_TYPE: 'drive',
    rclone_lowercase_is_not_a_real_var: 'kept-as-is-only-if-not-prefixed',
    UNDEFINED_ONE: undefined,
  } satisfies NodeJS.ProcessEnv;

  const env = buildRcloneEnv(
    { RCLONE_CONFIG_BASE_TYPE: 'webdav' },
    { RCLONE_RC_USER: 'u' },
    base,
  );
  assert.equal(env['PATH'], '/usr/bin');
  assert.equal(env['RCLONE_CONFIG'], undefined, 'an ambient config path must not survive');
  assert.equal(env['RCLONE_CONFIG_BASE_TYPE'], 'webdav', 'our definition must win');
  assert.equal(env['RCLONE_RC_USER'], 'u');
  assert.equal(env['UNDEFINED_ONE'], undefined);
});

// ── rcd argv (pure) ──────────────────────────────────────────────────────────

test('buildRcdArgs binds loopback, uses no config file, and omits rc creds from argv', () => {
  const args = buildRcdArgs({ host: '127.0.0.1', port: 0, logLevel: 'INFO' });
  assert.deepEqual(args, [
    'rcd',
    '--config=',
    '--rc-addr',
    '127.0.0.1:0',
    '--log-level',
    'INFO',
  ]);
  // Credentials go through the environment; argv is world-readable via /proc and `ps`.
  assert.ok(!args.some((a) => a.startsWith('--rc-user') || a.startsWith('--rc-pass')));

  assert.deepEqual(buildRcdArgs({ host: '127.0.0.1', port: 5572, cacheDir: '/c' }).slice(-2), [
    '--cache-dir',
    '/c',
  ]);
});

test('buildRcdArgs refuses a non-loopback bind and dangerous extraArgs', () => {
  assert.throws(() => buildRcdArgs({ host: '0.0.0.0', port: 0 }), /loopback only/);
  assert.throws(() => buildRcdArgs({ host: '100.64.1.2', port: 0 }), /loopback only/);
  assert.throws(() => assertLoopbackHost('192.168.1.5'), /loopback only/);
  assert.throws(() => buildRcdArgs({ host: '127.0.0.1', port: 70_000 }), /Invalid rc port/);
  for (const bad of ['--rc-no-auth', '--rc-serve', '--config=/etc/rclone.conf', '--rc-addr']) {
    assert.throws(
      () => buildRcdArgs({ host: '127.0.0.1', port: 0, extraArgs: [bad] }),
      /managed by RcloneDaemon/,
      `expected ${bad} to be rejected`,
    );
  }
});

test('parseRcServingUrl reads the port rclone actually bound', () => {
  assert.equal(
    parseRcServingUrl(
      '2026/07/22 17:02:42 NOTICE: Serving remote control on http://127.0.0.1:45593/',
    ),
    'http://127.0.0.1:45593',
  );
  // --use-json-log form.
  assert.equal(
    parseRcServingUrl(
      '{"level":"notice","msg":"Serving remote control on http://127.0.0.1:8080/","time":"..."}',
    ),
    'http://127.0.0.1:8080',
  );
  assert.equal(parseRcServingUrl('NOTICE: something else entirely'), null);
  // Defence in depth: a line claiming a non-loopback address is not trusted.
  assert.equal(parseRcServingUrl('Serving remote control on http://10.0.0.9:5572/'), null);
});

// ── RcClient (mocked transport) ──────────────────────────────────────────────

function stubClient(handler: (url: string, init: RequestInit) => Response): RcClient {
  return new RcClient({
    url: 'http://127.0.0.1:1234/',
    user: 'u',
    pass: 'p',
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) =>
      handler(String(input), init ?? {})) as unknown as typeof fetch,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('call() POSTs JSON with basic auth to <url>/<command>', async () => {
  let seenUrl = '';
  let seenInit: RequestInit = {};
  const client = stubClient((url, init) => {
    seenUrl = url;
    seenInit = init;
    return jsonResponse({ version: 'v1.74.4' });
  });

  const res = await client.call<{ version: string }>('core/version', {});
  assert.equal(res.version, 'v1.74.4');
  assert.equal(seenUrl, 'http://127.0.0.1:1234/core/version');
  assert.equal(seenInit.method, 'POST');
  assert.equal(seenInit.body, '{}');
  const headers = seenInit.headers as Record<string, string>;
  assert.equal(headers['authorization'], `Basic ${Buffer.from('u:p').toString('base64')}`);
  assert.equal(headers['content-type'], 'application/json');
});

test('an rc { error } payload becomes a typed RcError carrying rclone\'s string', async () => {
  const client = stubClient(() =>
    jsonResponse(
      {
        error: 'bisync aborted',
        input: { path1: '/a', path2: '/b', password: 'obscured-secret' },
        path: 'sync/bisync',
        status: 500,
      },
      500,
    ),
  );

  await assert.rejects(
    () => client.call('sync/bisync', { path1: '/a', password: 'obscured-secret' }),
    (err: unknown) => {
      assert.ok(err instanceof RcError);
      assert.equal(err.command, 'sync/bisync');
      assert.equal(err.status, 500);
      assert.equal(err.rcError, 'bisync aborted');
      // rclone echoes the request params back in `input`; they must never survive verbatim.
      const input = err.input as Record<string, unknown>;
      assert.equal(input['password'], REDACTED);
      assert.ok(!JSON.stringify(err.input).includes('obscured-secret'));
      assert.ok(!err.message.includes('obscured-secret'));
      return true;
    },
  );
});

test('a 200 response carrying the full rc error envelope is still treated as a failure', async () => {
  const client = stubClient(() =>
    jsonResponse(
      { error: 'directory not found', path: 'operations/list', status: 500, input: {} },
      200,
    ),
  );
  await assert.rejects(() => client.call('operations/list', {}), /directory not found/);
});

test("job/status's job-level error must NOT be mistaken for an rc call failure", async () => {
  // Verified live against rclone v1.74.4: a failed job is reported as HTTP 200 with
  // {"error":"directory not found","success":false,"finished":true} and no `path`/`status`.
  // If `call()` threw here, the sync engine could never read why a bisync failed.
  const client = stubClient(() =>
    jsonResponse({
      id: 1,
      executeId: 'e',
      group: 'job/1',
      finished: true,
      success: false,
      error: 'directory not found',
      duration: 0.002,
      startTime: '2026-07-22T17:20:45Z',
      output: {},
    }),
  );
  const status = await client.jobStatus(1);
  assert.equal(status.success, false);
  assert.equal(status.error, 'directory not found');
});

test('a non-2xx response without an error field still throws', async () => {
  const client = stubClient(() => new Response('', { status: 401 }));
  await assert.rejects(
    () => client.call('core/version', {}),
    (err: unknown) => err instanceof RcError && err.status === 401,
  );
});

test('unparseable JSON and transport failures map to RcError, not raw throws', async () => {
  const broken = stubClient(() => new Response('<html>nope', { status: 200 }));
  await assert.rejects(() => broken.call('core/version'), /unparseable JSON/);

  const refused = new RcClient({
    url: 'http://127.0.0.1:1/',
    user: 'u',
    pass: 'p',
    fetchImpl: (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch,
  });
  await assert.rejects(
    () => refused.call('core/version'),
    (err: unknown) => err instanceof RcError && err.status === 0,
  );
});

test('a timeout is reported as a timeout, and never leaks the request body', async () => {
  const client = new RcClient({
    url: 'http://127.0.0.1:1234/',
    user: 'u',
    pass: 'p',
    timeoutMs: 20,
    fetchImpl: ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'TimeoutError';
          reject(err);
        });
      })) as unknown as typeof fetch,
  });
  await assert.rejects(
    () => client.call('sync/bisync', { password: 'obscured-secret' }),
    (err: unknown) => {
      assert.ok(err instanceof RcError);
      assert.match(err.message, /timed out after 20ms/);
      assert.ok(!err.message.includes('obscured-secret'));
      assert.equal((err.input as Record<string, unknown>)['password'], REDACTED);
      return true;
    },
  );
});

test('callAsync adds _async and returns the job handle', async () => {
  let body: unknown;
  const client = stubClient((_url, init) => {
    body = JSON.parse(String(init.body));
    return jsonResponse({ jobid: 7, executeId: 'abc' });
  });
  const job = await client.callAsync('sync/bisync', { path1: '/a', path2: '/b', _group: 'p1' });
  assert.deepEqual(job, { jobid: 7, executeId: 'abc' });
  assert.deepEqual(body, { path1: '/a', path2: '/b', _group: 'p1', _async: true });
});

test('stats() scopes to a group only when one is given', async () => {
  const bodies: unknown[] = [];
  const client = stubClient((_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return jsonResponse({ bytes: 1 });
  });
  await client.stats('pair-abc');
  await client.stats();
  assert.deepEqual(bodies, [{ group: 'pair-abc' }, {}]);
});

test('waitForJob polls until finished and returns failures rather than throwing', async () => {
  let calls = 0;
  const client = stubClient(() => {
    calls += 1;
    return jsonResponse(
      calls < 3
        ? { id: 1, finished: false, success: false, error: '', duration: 0, startTime: '', executeId: 'e' }
        : {
            id: 1,
            finished: true,
            success: false,
            error: 'bisync aborted',
            duration: 1,
            startTime: '',
            executeId: 'e',
          },
    );
  });
  const status = await client.waitForJob(1, { pollMs: 1 });
  assert.equal(status.finished, true);
  assert.equal(status.success, false);
  assert.equal(status.error, 'bisync aborted');
});

test('RcClient never renders its credentials through util.inspect', async () => {
  const { inspect } = await import('node:util');
  const client = new RcClient({ url: 'http://127.0.0.1:1234/', user: 'u', pass: 'topsecret' });
  const rendered = inspect(client);
  assert.ok(!rendered.includes('topsecret'));
  assert.equal(client.url, 'http://127.0.0.1:1234');
});

// ── integration: a real rclone rcd ───────────────────────────────────────────

test(
  'integration: RcloneDaemon launches real rclone rcd and answers core/version',
  { skip: RCLONE_AVAILABLE ? false : 'rclone not installed', timeout: 60_000 },
  async () => {
    const daemon = new RcloneDaemon({
      // An env-only crypt remote over a local base remote: proves the whole no-config-file path.
      remotes: {
        base: { type: 'local', parameters: {} },
        v_test: cryptRemote({
          remote: '/nonexistent-path-for-listing-only',
          obscuredPassword: obscure('integration-test-passphrase'),
          crypt: CRYPT,
        }),
      },
      healthCheckIntervalMs: 1_000,
      startTimeoutMs: 20_000,
    });

    try {
      await daemon.start();
      assert.ok(daemon.url !== null, 'expected an rc URL parsed from rclone stderr');
      assert.match(daemon.url, /^http:\/\/127\.0\.0\.1:\d+$/);

      const client = daemon.client;
      assert.ok(client !== null);

      const version = await client.version();
      assert.match(version.version, /^v\d+\.\d+/);

      // No config file: rclone must see exactly the remotes we injected via the environment,
      // lower-cased, and nothing from ~/.config/rclone/rclone.conf.
      const remotes = (await client.listRemotes()).sort();
      assert.deepEqual(remotes, ['base', 'v_test']);

      const paths = await client.call<{ config: string }>('config/paths', {});
      assert.equal(paths.config, '', 'rcd must be running with no config file at all');

      // Wrong credentials are rejected — the rc API is never unauthenticated.
      const badClient = new RcClient({ url: daemon.url, user: 'nope', pass: 'nope' });
      await assert.rejects(
        () => badClient.version(),
        (err: unknown) => err instanceof RcError && err.status === 401,
      );
    } finally {
      await daemon.stop();
    }

    assert.equal(daemon.isRunning, false);
    assert.equal(daemon.url, null);
  },
);

test(
  'integration: restartWithEnv replaces the remote set and rebinds a new port',
  { skip: RCLONE_AVAILABLE ? false : 'rclone not installed', timeout: 60_000 },
  async () => {
    const daemon = new RcloneDaemon({ remotes: { base: { type: 'local', parameters: {} } } });
    try {
      await daemon.start();
      const firstUrl = daemon.url;
      assert.ok(firstUrl !== null);
      assert.deepEqual(await daemon.client?.listRemotes(), ['base']);

      await daemon.restartWithEnv(
        buildRemoteEnv({
          base: { type: 'local', parameters: {} },
          v_new: cryptRemote({
            remote: 'base:/vaults/new',
            obscuredPassword: obscure('another-passphrase'),
            crypt: CRYPT,
          }),
        }),
      );

      assert.ok(daemon.url !== null);
      assert.notEqual(daemon.url, firstUrl, 'port 0 must yield a fresh ephemeral port');
      assert.deepEqual((await daemon.client?.listRemotes())?.sort(), ['base', 'v_new']);
    } finally {
      await daemon.stop();
    }
  },
);
