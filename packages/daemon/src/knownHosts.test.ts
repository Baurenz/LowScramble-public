import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { ControlError } from './errors.js';
import {
  assertScannableHost,
  forgetHostKeys,
  hasPinnedKeys,
  knownHostsPathFor,
} from './knownHosts.js';

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), 'lowscramble-kh-'));
}

// ── the argv guard ───────────────────────────────────────────────────────────
//
// `ssh-keyscan` has no `--` end-of-options marker, so a host that starts with `-` is read as a
// flag — and `-oProxyCommand=…` is a documented way to make an SSH client execute a command.

void test('a host shaped like an ssh option is refused before it can reach argv', () => {
  for (const host of [
    '-oProxyCommand=calc.exe',
    '-J attacker',
    '-',
    '--',
  ]) {
    assert.throws(() => assertScannableHost(host), ControlError, `accepted ${JSON.stringify(host)}`);
  }
});

void test('a host containing shell metacharacters is refused', () => {
  for (const host of ['a;rm -rf /', 'a|b', 'a b', 'a$(whoami)', 'a`id`', 'a&b', 'a\nb', 'a/b']) {
    assert.throws(() => assertScannableHost(host), ControlError, `accepted ${JSON.stringify(host)}`);
  }
});

void test('ordinary hostnames and IPs are accepted', () => {
  for (const host of [
    '100.80.0.42',
    'homeserver',
    'nas.local',
    'nasbox.fritz.box',
    'fd7a:115c:a1e0::1',
    '192.0.2.25',
  ]) {
    assertScannableHost(host);
  }
});

void test('a host may not start or end with a separator', () => {
  for (const host of ['.homeserver', 'homeserver.', '-homeserver', 'homeserver-', ':a', 'a:']) {
    assert.throws(() => assertScannableHost(host), ControlError, `accepted ${JSON.stringify(host)}`);
  }
});

// ── the pin file ─────────────────────────────────────────────────────────────

void test('a file holding only comments does not count as pinned', async () => {
  const root = tmpRoot();
  const path = knownHostsPathFor(root, 't1');
  await mkdir(dirname(path), { recursive: true });
  // `ssh-keyscan` always prints these `#` banner lines; a file with nothing else pins nothing, and
  // rclone would silently accept any host key. It must not read as success.
  await writeFile(path, '# 100.80.0.42:22 SSH-2.0-Tailscale\n# 100.80.0.42:22 SSH-2.0-Tailscale\n');
  assert.equal(await hasPinnedKeys(path), false);
});

void test('a file with a real key line counts as pinned', async () => {
  const root = tmpRoot();
  const path = knownHostsPathFor(root, 't1');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '# banner\n100.80.0.42 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILMV\n');
  assert.equal(await hasPinnedKeys(path), true);
});

void test('a missing pin file reads as not pinned rather than throwing', async () => {
  assert.equal(await hasPinnedKeys(knownHostsPathFor(tmpRoot(), 'absent')), false);
});

void test('forgetting keys is idempotent and never throws for a target that has none', async () => {
  const root = tmpRoot();
  await forgetHostKeys(root, 'never-existed');
  await forgetHostKeys(root, 'never-existed');
});

void test('each target gets its own pin file, so removing one cannot unpin another', () => {
  const root = tmpRoot();
  assert.notEqual(knownHostsPathFor(root, 'a'), knownHostsPathFor(root, 'b'));
});
