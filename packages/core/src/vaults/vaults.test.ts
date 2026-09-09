import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { reveal } from '../rclone/obscure.js';
import { WrongPassphraseError, type SecretRef, type SecretStore } from '../secrets/SecretStore.js';
import { SettingsStore } from '../settings/SettingsStore.js';
import {
  VaultManager,
  VaultNotFoundError,
  cryptKeyRef,
  deriveVaultSalt,
  type VaultManagerEvent,
} from './VaultManager.js';
import {
  VaultValidationError,
  localPathsOverlap,
  remotePathsOverlap,
  slugifyVaultName,
} from './validation.js';

const IS_WINDOWS = process.platform === 'win32';

/** In-memory SecretStore. `#locked` lets a test model a keystore that has not been unlocked. */
class FakeSecretStore implements SecretStore {
  readonly backend = 'encrypted-file' as const;
  readonly values = new Map<string, string>();
  #unlocked = true;

  isUnlocked(): boolean {
    return this.#unlocked;
  }
  async unlock(): Promise<void> {
    this.#unlocked = true;
  }
  setLocked(): void {
    this.#unlocked = false;
  }
  async get(ref: SecretRef): Promise<string | null> {
    return this.values.get(ref.key) ?? null;
  }
  async set(ref: SecretRef, value: string): Promise<void> {
    this.values.set(ref.key, value);
  }
  async delete(ref: SecretRef): Promise<void> {
    this.values.delete(ref.key);
  }
  async list(): Promise<SecretRef[]> {
    return [...this.values.keys()].map((key) => ({ key }));
  }
}

interface Harness {
  root: string;
  work: string;
  settings: SettingsStore;
  secrets: FakeSecretStore;
  manager: VaultManager;
  events: VaultManagerEvent[];
  dir(name: string): string;
}

let idCounter = 0;

async function harness(): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), 'lowscramble-vaults-'));
  const root = join(base, 'config');
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });

  const settings = await SettingsStore.open({
    root,
    logger: () => undefined,
    hostname: () => 'test-host',
    now: () => new Date('2026-07-22T12:00:00.000Z'),
    newId: () => `dev-${++idCounter}`,
  });
  const secrets = new FakeSecretStore();
  const manager = await VaultManager.open({
    settings,
    secrets,
    newId: () => `id-${++idCounter}`,
    now: () => new Date('2026-07-22T12:00:00.000Z'),
  });
  const events: VaultManagerEvent[] = [];
  manager.on((e) => void events.push(e));
  return {
    root,
    work,
    settings,
    secrets,
    manager,
    events,
    dir(name: string) {
      const p = join(work, name);
      mkdirSync(p, { recursive: true });
      return p;
    },
  };
}

// ── creation, assembly, and the two-file split ───────────────────────────────────────────────

test('create() stores obscured crypt material and never exposes the passphrase', async () => {
  const h = await harness();
  const vault = await h.manager.create({ name: 'Photos', encryption: 'passphrase', passphrase: 'correct horse battery' });

  assert.equal(vault.name, 'Photos');
  assert.equal(vault.scrambleRemotePath, 'vaults/photos');
  assert.equal(vault.cryptKeyRef, cryptKeyRef(vault.id));
  assert.equal(vault.defaultMode, 'sync');

  // Nothing on the returned object, and nothing in a serialisation of it, is the passphrase.
  assert.ok(!JSON.stringify(vault).includes('correct horse battery'));

  const stored = h.secrets.values.get(cryptKeyRef(vault.id));
  assert.ok(stored, 'crypt material must be in the SecretStore');
  const envelope = JSON.parse(stored) as { v: number; password: string; password2: string };
  assert.equal(envelope.v, 1);
  assert.equal(
    reveal(envelope.password),
    'correct horse battery',
    'rclone treats an env-injected password as already obscured — we must store the obscured form',
  );
  assert.equal(reveal(envelope.password2), deriveVaultSalt(vault.id));
  assert.notEqual(envelope.password, 'correct horse battery');
});

// ── ADR-0014: our own encryption layer is opt-in ─────────────────────────────────────────────

test('create() defaults to Scramble-only encryption — no passphrase, no key stored', async () => {
  const h = await harness();
  const vault = await h.manager.create({ name: 'Photos' });

  assert.equal(vault.encryption, 'scramble');
  assert.equal(
    vault.cryptKeyRef,
    undefined,
    'no layer of ours means no key handle — absence is the type-level signal',
  );
  assert.equal(
    h.secrets.values.has(cryptKeyRef(vault.id)),
    false,
    'nothing may be written to the SecretStore for a vault with no client-side layer',
  );
  assert.equal(
    h.manager.state(vault.id),
    'unlocked',
    'there is no key to be missing, so it can never be locked or ciphertext-only',
  );
});

test('create() refuses a passphrase it would never use', async () => {
  const h = await harness();
  // Silently ignoring it is the dangerous outcome: the user would believe the vault is protected
  // by a passphrase that was thrown away.
  await assert.rejects(
    () => h.manager.create({ name: 'Photos', passphrase: 'pw' }),
    (err: unknown) => err instanceof VaultValidationError && /takes no passphrase/.test(String(err)),
  );
});

test('create() still requires a passphrase when the extra layer IS requested', async () => {
  const h = await harness();
  await assert.rejects(
    () => h.manager.create({ name: 'Photos', encryption: 'passphrase' }),
    VaultValidationError,
  );
});

test('a Scramble-only vault has no lock/unlock/forget — each refuses rather than lying', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'Plain' });
  for (const call of [
    () => h.manager.unlock(v.id, 'pw'),
    () => h.manager.lock(v.id),
    () => h.manager.forgetKey(v.id),
    () => h.manager.cryptMaterial(v.id),
  ]) {
    await assert.rejects(call, VaultValidationError);
  }
  assert.equal(h.manager.state(v.id), 'unlocked', 'and the state never moved');
});

test('a locked SecretStore leaves a Scramble-only vault fully usable', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'Plain' });
  h.secrets.setLocked();
  await h.manager.refreshStates();
  // The whole point: nothing about this vault depends on our keystore being open.
  assert.equal(h.manager.state(v.id), 'unlocked');
  assert.deepEqual(
    h.manager.unlockedVaultIds(),
    [v.id],
    'and every "which vaults are usable" answer must agree with state()',
  );
});

test('create() defaults to NOT encrypting filenames/directory names (user, 2026-07-23)', async () => {
  const h = await harness();
  const vault = await h.manager.create({ name: 'Photos', encryption: 'passphrase', passphrase: 'pw' });
  assert.deepEqual(vault.crypt, { filenameEncryption: 'off', directoryNameEncryption: false });
});

test('create() still honours an explicit opt-in to filename/directory-name encryption', async () => {
  const h = await harness();
  const vault = await h.manager.create({
    name: 'Photos',
    encryption: 'passphrase',
    passphrase: 'pw',
    crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
  });
  assert.deepEqual(vault.crypt, { filenameEncryption: 'standard', directoryNameEncryption: true });
});

test('vault definitions land in global.json and folder pairs in device.json — never mixed', async () => {
  const h = await harness();
  const vault = await h.manager.create({ name: 'Photos', encryption: 'passphrase', passphrase: 'pw' });
  const local = h.dir('photos');
  await h.manager.addFolder({ vaultId: vault.id, localPath: local });

  const globalRaw = await readFile(join(h.root, 'global.json'), 'utf8');
  const deviceRaw = await readFile(join(h.root, 'device.json'), 'utf8');

  assert.ok(!globalRaw.includes(local), 'a local path must never reach the synced document');
  assert.ok(!globalRaw.includes('localPath'));
  assert.ok(!globalRaw.includes('folderPairs'));
  assert.ok(!globalRaw.includes('pw'));
  assert.ok(deviceRaw.includes(local));

  // ...and the assembled Vault still shows both halves as one object.
  const assembled = h.manager.require(vault.id);
  assert.equal(assembled.folders.length, 1);
  assert.equal(assembled.folders[0]?.localPath, local);
});

test('a second vault cannot reuse a name or nest inside another vault’s remote path', async () => {
  const h = await harness();
  await h.manager.create({ name: 'Photos', encryption: 'passphrase', passphrase: 'pw' });
  await assert.rejects(() => h.manager.create({ name: 'photos', encryption: 'passphrase', passphrase: 'pw' }), VaultValidationError);
  await assert.rejects(
    () => h.manager.create({ name: 'Nested', scrambleRemotePath: 'vaults/photos/2026', encryption: 'passphrase', passphrase: 'pw' }),
    /overlaps vault/,
  );
  await assert.rejects(
    () => h.manager.create({ name: 'Parent', scrambleRemotePath: 'vaults', encryption: 'passphrase', passphrase: 'pw' }),
    /overlaps vault/,
  );
  // A sibling is fine.
  await h.manager.create({ name: 'Docs', encryption: 'passphrase', passphrase: 'pw' });
  assert.equal(h.manager.list().length, 2);
});

test('a vault rooted at the account root, or escaping it, is refused', async () => {
  const h = await harness();
  for (const bad of ['', '/', '..', '../elsewhere', 'a/../../b', 'a\\b', 'weird:remote', 'a,b']) {
    await assert.rejects(
      () => h.manager.create({ name: `V${bad}x`, scrambleRemotePath: bad, encryption: 'passphrase', passphrase: 'pw' }),
      VaultValidationError,
      `expected scrambleRemotePath ${JSON.stringify(bad)} to be refused`,
    );
  }
});

test('a vault cannot be rooted at (or inside) a path LowScramble writes to itself', async () => {
  // Without this, picking the plausible-looking `sandbox-speedtest` would have the Geek-mode speed
  // test MKCOL/PUT/DELETE straight into a real synced tree on every run.
  const h = await harness();
  const reserved = [
    'sandbox-speedtest',
    'sandbox-speedtest/nested',
    '/sandbox-speedtest',
    '_scramblesync',
    '_scramblesync/deep/er',
  ];
  for (const bad of reserved) {
    await assert.rejects(
      () => h.manager.create({ name: `V-${bad.replace(/\W/g, '')}`, scrambleRemotePath: bad, encryption: 'passphrase', passphrase: 'pw' }),
      VaultValidationError,
      `expected scrambleRemotePath ${JSON.stringify(bad)} to be refused`,
    );
  }
  // A merely similar name is still fine — the guard is on path segments, not substrings.
  const ok = await h.manager.create({
    name: 'Lookalike',
    scrambleRemotePath: 'sandbox-speedtest-notes',
    encryption: 'passphrase',
    passphrase: 'pw',
  });
  assert.equal(ok.scrambleRemotePath, 'sandbox-speedtest-notes');
});

// ── folder-pair validation ───────────────────────────────────────────────────────────────────

test('addFolder rejects a localPath that is not an existing absolute directory', async () => {
  const h = await harness();
  const vault = await h.manager.create({ name: 'Photos', encryption: 'passphrase', passphrase: 'pw' });

  await assert.rejects(
    () => h.manager.addFolder({ vaultId: vault.id, localPath: 'relative/path' }),
    /must be absolute/,
  );
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: vault.id, localPath: join(h.work, 'does-not-exist') }),
    /does not exist/,
  );
  // A file, not a directory.
  const { writeFileSync } = await import('node:fs');
  const file = join(h.work, 'a-file.txt');
  writeFileSync(file, 'x');
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: vault.id, localPath: file }),
    /is not a directory/,
  );
});

test('addFolder refuses nested or duplicate local paths — including across vaults', async () => {
  const h = await harness();
  const a = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  const b = await h.manager.create({ name: 'B', encryption: 'passphrase', passphrase: 'pw' });

  const parent = h.dir('tree');
  const child = h.dir('tree/inner');
  const sibling = h.dir('other');

  await h.manager.addFolder({ vaultId: a.id, localPath: parent, remoteSubpath: 'tree' });

  // Exact duplicate.
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: a.id, localPath: parent, remoteSubpath: 'dup' }),
    /overlaps the folder already synced/,
  );
  // Child inside an existing root.
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: a.id, localPath: child, remoteSubpath: 'inner' }),
    /overlaps the folder already synced/,
  );
  // Same, but in a DIFFERENT vault — bisync baselines collide just as badly.
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: b.id, localPath: child, remoteSubpath: 'inner' }),
    /overlaps the folder already synced/,
  );
  // Trailing separator must not defeat the check.
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: b.id, localPath: `${parent}/`, remoteSubpath: 'dup2' }),
    /overlaps the folder already synced/,
  );
  // A genuine sibling is accepted.
  const pair = await h.manager.addFolder({ vaultId: b.id, localPath: sibling });
  assert.equal(pair.localPath, sibling);
});

test('a parent added AFTER its child is refused too (the check is symmetric)', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  const parent = h.dir('tree');
  const child = h.dir('tree/inner');
  await h.manager.addFolder({ vaultId: v.id, localPath: child, remoteSubpath: 'inner' });
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: v.id, localPath: parent, remoteSubpath: 'tree' }),
    /overlaps the folder already synced/,
  );
});

test('a symlink pointing at an already-synced folder is caught', { skip: IS_WINDOWS }, async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  const real = h.dir('real');
  const link = join(h.work, 'link');
  symlinkSync(real, link);

  await h.manager.addFolder({ vaultId: v.id, localPath: real, remoteSubpath: 'real' });
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: v.id, localPath: link, remoteSubpath: 'link' }),
    /overlaps the folder already synced/,
    'string comparison alone would accept the symlink; the check must use realpath',
  );
});

test('a folder containing LowScramble’s own config directory is refused', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: v.id, localPath: h.root }),
    /config directory/,
  );
  // ...and its parent, which would sweep the keystore up with it.
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: v.id, localPath: join(h.root, '..') }),
    /config directory/,
  );
});

test('remoteSubpath rejects traversal, absolute paths, backslashes, NUL and rclone syntax', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  const local = h.dir('data');

  const cases: Array<[string, RegExp]> = [
    ['../escape', /escape the vault root/],
    ['a/../../b', /escape the vault root/],
    ['/absolute', /remove the leading/],
    ['a\\b', /'\/'-separated/],
    ['a\0b', /NUL byte/],
    ['other:remote', /remote\//],
    ['a,b', /remote\//],
    ['_trash/old', /_trash/],
  ];
  for (const [bad, pattern] of cases) {
    await assert.rejects(
      () => h.manager.addFolder({ vaultId: v.id, localPath: local, remoteSubpath: bad }),
      pattern,
      `expected remoteSubpath ${JSON.stringify(bad)} to be refused`,
    );
  }

  // The normalising (non-escaping) forms are accepted and canonicalised.
  const pair = await h.manager.addFolder({
    vaultId: v.id,
    localPath: local,
    remoteSubpath: 'a//b/./c/',
  });
  assert.equal(pair.remoteSubpath, 'a/b/c');
});

test('two folder pairs cannot map nested remote subpaths inside one vault', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  await h.manager.addFolder({ vaultId: v.id, localPath: h.dir('one'), remoteSubpath: 'shared' });
  await assert.rejects(
    () => h.manager.addFolder({ vaultId: v.id, localPath: h.dir('two'), remoteSubpath: 'shared/inner' }),
    /overlaps the pair already mapped/,
  );
  // And moving an existing pair onto another pair's subtree is refused as well.
  await h.manager.addFolder({ vaultId: v.id, localPath: h.dir('three'), remoteSubpath: 'separate' });
  const pairs = h.manager.require(v.id).folders;
  const third = pairs.find((p) => p.remoteSubpath === 'separate');
  assert.ok(third);
  await assert.rejects(
    () => h.manager.updateFolder(v.id, third.id, { remoteSubpath: 'shared/deep' }),
    /overlaps the pair already mapped/,
  );
});

test('folder pairs inherit the vault default mode but may override it per pair', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', defaultMode: 'backup', encryption: 'passphrase', passphrase: 'pw' });
  const inherited = await h.manager.addFolder({ vaultId: v.id, localPath: h.dir('one') });
  const explicit = await h.manager.addFolder({
    vaultId: v.id,
    localPath: h.dir('two'),
    mode: 'sync',
  });
  assert.equal(inherited.mode, 'backup');
  assert.equal(explicit.mode, 'sync');

  const updated = await h.manager.updateFolder(v.id, inherited.id, { mode: 'sync', enabled: false });
  assert.equal(updated.mode, 'sync');
  assert.equal(updated.enabled, false);

  await h.manager.removeFolder(v.id, inherited.id);
  assert.equal(h.manager.require(v.id).folders.length, 1);
  await assert.rejects(() => h.manager.removeFolder(v.id, inherited.id), /has no folder pair/);
});

// ── state machine ────────────────────────────────────────────────────────────────────────────

test('lock / unlock / ciphertext-only state machine', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'right' });
  assert.equal(h.manager.state(v.id), 'unlocked');

  assert.equal(await h.manager.lock(v.id), 'locked');
  assert.equal(h.manager.state(v.id), 'locked');
  await assert.rejects(() => h.manager.cryptMaterial(v.id), /is locked/);

  await assert.rejects(() => h.manager.unlock(v.id, 'wrong'), WrongPassphraseError);
  assert.equal(h.manager.state(v.id), 'locked', 'a failed unlock must not change state');

  assert.equal(await h.manager.unlock(v.id, 'right'), 'unlocked');
  const material = await h.manager.cryptMaterial(v.id);
  assert.equal(reveal(material.obscuredPassword), 'right');

  // The key leaving this device (another machine, or `forgetKey`) → ciphertext-only.
  assert.equal(await h.manager.forgetKey(v.id), 'ciphertext-only');
  await assert.rejects(() => h.manager.cryptMaterial(v.id), /ciphertext-only/);

  // On a ciphertext-only device the passphrase provisions the key locally.
  assert.equal(await h.manager.unlock(v.id, 'a different passphrase'), 'unlocked');
  assert.equal(reveal((await h.manager.cryptMaterial(v.id)).obscuredPassword), 'a different passphrase');

  assert.throws(() => h.manager.state('nope'), VaultNotFoundError);
});

test('a vault whose key is absent from this device loads as ciphertext-only', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });

  // Simulate a second device: same settings, empty keystore.
  const otherSecrets = new FakeSecretStore();
  const other = await VaultManager.open({ settings: h.settings, secrets: otherSecrets });
  assert.equal(other.state(v.id), 'ciphertext-only');
  assert.equal(other.list().length, 1, 'a ciphertext-only vault is still listed and transportable');
});

test('state events are emitted on every transition', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  h.events.length = 0;
  await h.manager.lock(v.id);
  await h.manager.unlock(v.id, 'pw');
  const states = h.events
    .filter((e): e is Extract<VaultManagerEvent, { type: 'vault-state' }> => e.type === 'vault-state')
    .map((e) => e.state);
  assert.deepEqual(states, ['locked', 'unlocked']);
});

test('refreshStates picks up a key removed from the keystore out-of-band', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  h.secrets.values.delete(cryptKeyRef(v.id));
  h.events.length = 0;
  await h.manager.refreshStates();
  assert.equal(h.manager.state(v.id), 'ciphertext-only');
  assert.deepEqual(h.events, [{ type: 'vault-state', vaultId: v.id, state: 'ciphertext-only' }]);
});

test('a locked SecretStore makes every vault ciphertext-only rather than throwing', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  h.secrets.setLocked();
  await h.manager.refreshStates();
  assert.equal(h.manager.state(v.id), 'ciphertext-only');
  await assert.rejects(() => h.manager.unlock(v.id, 'pw'), /locked/);
});

// ── removal ──────────────────────────────────────────────────────────────────────────────────

test('remove() drops the definition, the folder pairs and the key', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });
  await h.manager.addFolder({ vaultId: v.id, localPath: h.dir('one') });

  await h.manager.remove(v.id);
  assert.equal(h.manager.get(v.id), undefined);
  assert.equal(h.secrets.values.has(cryptKeyRef(v.id)), false);
  // v5 keeps folders in a flat `folders` array rather than a map keyed by vault id, so "the pairs
  // went too" is now: nothing left on disk points at this vault, and a folder that had no other
  // destination is gone with it. (The old `Object.hasOwn(device.folderPairs, …)` form was a cast,
  // so it kept compiling after the migration and simply threw at runtime.)
  const device = JSON.parse(await readFile(join(h.root, 'device.json'), 'utf8')) as {
    folders: { destinations: { kind: string; vaultId?: string }[] }[];
  };
  assert.equal(
    device.folders.some((f) => f.destinations.some((d) => d.kind === 'scramble' && d.vaultId === v.id)),
    false,
  );
  assert.deepEqual(device.folders, [], 'the folder had no other destination, so it goes too');
});

test('remove({deleteRemote}) destroys the remote FIRST and aborts the whole removal on failure', async () => {
  const base = mkdtempSync(join(tmpdir(), 'lowscramble-vaults-'));
  const settings = await SettingsStore.open({ root: join(base, 'config'), logger: () => undefined });
  const secrets = new FakeSecretStore();
  let called = 0;
  const manager = await VaultManager.open({
    settings,
    secrets,
    destroyRemote: async () => {
      called += 1;
      throw new Error('bridge is down');
    },
  });
  const v = await manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });

  await assert.rejects(() => manager.remove(v.id, { deleteRemote: true }), /bridge is down/);
  assert.equal(called, 1);
  assert.ok(manager.get(v.id), 'the vault must survive a failed remote destruction');
  assert.ok(secrets.values.has(cryptKeyRef(v.id)), 'the key must survive — the ciphertext still exists');

  // Without a destroyRemote hook the request is refused rather than silently downgraded.
  const noHook = await VaultManager.open({ settings, secrets });
  await assert.rejects(() => noHook.remove(v.id, { deleteRemote: true }), /no destroyRemote hook/);
});

test('pruneOrphanKeys reclaims keystore entries for vaults that no longer exist', async () => {
  const h = await harness();
  h.secrets.values.set(cryptKeyRef('long-gone'), '{"v":1,"password":"x","password2":"y"}');
  h.secrets.values.set('scramble:webdav', 'not-a-vault-key');
  const v = await h.manager.create({ name: 'A', encryption: 'passphrase', passphrase: 'pw' });

  const pruned = await h.manager.pruneOrphanKeys();
  assert.deepEqual(pruned, [cryptKeyRef('long-gone')]);
  assert.ok(h.secrets.values.has('scramble:webdav'), 'non-vault secrets must be left alone');
  assert.ok(h.secrets.values.has(cryptKeyRef(v.id)));
});

// ── persistence round trip ───────────────────────────────────────────────────────────────────

test('everything survives a reload from disk', async () => {
  const h = await harness();
  const v = await h.manager.create({
    name: 'Photos',
    defaultMode: 'backup',
    encryption: 'passphrase',
    passphrase: 'pw',
    scheduleIntervalSeconds: 600,
  });
  const local = h.dir('photos');
  await h.manager.addFolder({
    vaultId: v.id,
    localPath: local,
    remoteSubpath: 'pics',
    excludes: ['*.tmp', '*.tmp', ' '],
  });

  const reopened = await SettingsStore.open({ root: h.root, logger: () => undefined });
  assert.deepEqual(reopened.repairs, [], 'a document we just wrote must load without repairs');
  const manager = await VaultManager.open({ settings: reopened, secrets: h.secrets });
  const vault = manager.require(v.id);

  assert.equal(vault.name, 'Photos');
  assert.equal(vault.defaultMode, 'backup');
  assert.equal(vault.schedule.intervalSeconds, 600);
  assert.equal(vault.createdAt, '2026-07-22T12:00:00.000Z');
  assert.equal(vault.folders.length, 1);
  assert.equal(vault.folders[0]?.localPath, local);
  assert.equal(vault.folders[0]?.mode, 'backup');
  assert.deepEqual(vault.folders[0]?.excludes, ['*.tmp'], 'duplicates and blanks are normalised away');
  assert.equal(manager.state(v.id), 'locked', 'a fresh process starts with nothing unlocked');
});

test('two folders whose names share no ASCII characters still get distinct remote subpaths', async () => {
  const h = await harness();
  const v = await h.manager.create({ name: 'Docs', encryption: 'passphrase', passphrase: 'pw' });
  // Both basenames slugify to the empty string; a constant fallback would map them to the same
  // subpath and the second addFolder would be refused as "overlaps" — nonsense from the user's side.
  const a = await h.manager.addFolder({ vaultId: v.id, localPath: h.dir('写真') });
  const b = await h.manager.addFolder({ vaultId: v.id, localPath: h.dir('Фото') });
  assert.notEqual(a.remoteSubpath, b.remoteSubpath);
  for (const sub of [a.remoteSubpath, b.remoteSubpath]) {
    assert.match(sub, /^vault-[0-9a-f]{8}$/);
  }
  // Deterministic: the same name always derives the same subpath.
  assert.equal(slugifyVaultName('写真'), a.remoteSubpath);
});

test('two vaults whose names share no ASCII characters get distinct remote paths', async () => {
  const h = await harness();
  const a = await h.manager.create({ name: '写真', encryption: 'passphrase', passphrase: 'pw' });
  const b = await h.manager.create({ name: 'Фото', encryption: 'passphrase', passphrase: 'pw' });
  assert.notEqual(a.scrambleRemotePath, b.scrambleRemotePath);
});

// ── the overlap predicates themselves ────────────────────────────────────────────────────────

test('overlap predicates', () => {
  assert.equal(remotePathsOverlap('a/b', 'a/b'), true);
  assert.equal(remotePathsOverlap('a/b', 'a'), true);
  assert.equal(remotePathsOverlap('a', 'a/b'), true);
  assert.equal(remotePathsOverlap('', 'anything'), true, 'the vault root encloses everything');
  assert.equal(remotePathsOverlap('a/b', 'a/bc'), false, 'a prefix is not a parent');
  assert.equal(remotePathsOverlap('a/b', 'c/d'), false);

  const sep = IS_WINDOWS ? '\\' : '/';
  const base = IS_WINDOWS ? 'C:\\data' : '/data';
  assert.equal(localPathsOverlap(base, base), true);
  assert.equal(localPathsOverlap(`${base}${sep}x`, base), true);
  assert.equal(localPathsOverlap(base, `${base}${sep}x`), true);
  assert.equal(localPathsOverlap(`${base}${sep}`, base), true);
  assert.equal(localPathsOverlap(`${base}-other`, base), false, 'a prefix is not a parent');
});
