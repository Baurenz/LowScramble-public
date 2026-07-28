import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlServer, controlSocketPath } from '@lowscramble/ipc';
import { DaemonBridge } from './daemon.js';
import type { ConnectionStore } from './connection.js';

/**
 * Regression coverage for the "Test connection tests the wrong thing" bug (found live, 2026-07-23):
 * the desktop's own connection form called the no-args `connect()`/`test()` path, which re-probes
 * whatever is PERSISTED — on a machine that has never saved a connection, that silently tested
 * `mode: 'local'` while the visible form showed an unsaved Tailscale host/port/token, always
 * reporting a misleading "Daemon did not answer a health check." regardless of what was on screen.
 *
 * `testValues()` must probe the CANDIDATE values instead, and in particular must resolve the token
 * for the EXACT host:port being tested, never the persisted target's token.
 */

function fakeConnections(tokenFor: (host: string, port: number) => Promise<string | undefined>): {
  store: ConnectionStore;
  calls: Array<[string, number]>;
} {
  const calls: Array<[string, number]> = [];
  const store = {
    async tokenFor(host: string, port: number): Promise<string | undefined> {
      calls.push([host, port]);
      return tokenFor(host, port);
    },
    async info() {
      return { mode: 'local' as const, hasToken: false, keychainAvailable: true };
    },
  } as unknown as ConnectionStore;
  return { store, calls };
}

void test('testValues rejects a non-tailnet host before ever looking up a token', async () => {
  const { store, calls } = fakeConnections(async () => 'should-never-be-used');
  const bridge = new DaemonBridge(store);
  const result = await bridge.testValues({ mode: 'tailscale', host: '10.0.0.5', port: 47433 });

  assert.equal(result.state, 'error');
  assert.match(result.lastError ?? '', /100\.64\.0\.0\/10/);
  assert.deepEqual(calls, [], 'must fail validation before any token lookup');
});

void test('testValues reports a clear error for a fresh target with no stored token — never silently probes something else', async () => {
  const { store, calls } = fakeConnections(async () => undefined); // nothing saved for THIS host:port
  const bridge = new DaemonBridge(store);
  const result = await bridge.testValues({ mode: 'tailscale', host: '100.64.1.2', port: 47433 });

  assert.equal(result.state, 'error');
  assert.match(result.lastError ?? '', /bearer token is required/i);
  assert.deepEqual(calls, [['100.64.1.2', 47433]], 'must look up the token for the CANDIDATE target');
});

void test('testValues, local mode, reaches a real daemon end-to-end (no token, no persistence)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ls-testvalues-'));
  const prevRuntimeDir = process.env['XDG_RUNTIME_DIR'];
  process.env['XDG_RUNTIME_DIR'] = dir;
  // Use the real target-resolution function rather than hand-building a UnixControlTarget — a
  // hand-built target previously omitted `dir`, which skipped ControlServer's ensureSecureDir()
  // call and reproduced the exact fresh-machine-boot ENOENT this project already fixed once
  // (packages/ipc/src/server.ts, commit 808736d) — this time in the test harness itself.
  const target = controlSocketPath();
  const server = new ControlServer({
    target,
    handler: async (req) => (req.op === 'status' ? { ok: true, data: {} } : { ok: false }),
  });
  await server.listen();
  try {
    const { store } = fakeConnections(async () => undefined);
    const bridge = new DaemonBridge(store);
    const result = await bridge.testValues({ mode: 'local' });
    assert.equal(result.state, 'connected');
    assert.equal(result.lastError, undefined);
  } finally {
    await server.close();
    if (prevRuntimeDir === undefined) delete process.env['XDG_RUNTIME_DIR'];
    else process.env['XDG_RUNTIME_DIR'] = prevRuntimeDir;
    await rm(dir, { recursive: true, force: true });
  }
});
