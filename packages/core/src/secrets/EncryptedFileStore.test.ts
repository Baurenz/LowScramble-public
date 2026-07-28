import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EncryptedFileStore, type KdfParams } from './EncryptedFileStore.js';
import { SecretStoreLockedError, WrongPassphraseError } from './SecretStore.js';

// Fast KDF params for tests (do NOT use in production — production defaults are 64 MiB / t=3).
const FAST: KdfParams = { t: 2, m: 8192, p: 1 };

function tmpKeystore(): string {
  return join(mkdtempSync(join(tmpdir(), 'ss-ks-')), 'keystore.enc');
}

test('round-trips secrets and persists across instances', async () => {
  const path = tmpKeystore();
  const a = new EncryptedFileStore({
    path,
    passphrase: 'correct horse battery staple',
    argon: FAST,
    createIfMissing: true,
  });
  await a.unlock();
  assert.equal(a.isUnlocked(), true);

  await a.set({ key: 'vault:1:crypt' }, 'obscured-secret');
  await a.set({ key: 'scramble:webdav' }, 'bridge-pw');
  assert.equal(await a.get({ key: 'vault:1:crypt' }), 'obscured-secret');
  assert.deepEqual(
    (await a.list()).map((r) => r.key).sort(),
    ['scramble:webdav', 'vault:1:crypt'],
  );

  // A fresh instance with the same passphrase reads the persisted data. createIfMissing is NOT
  // needed here — the file now exists.
  const b = new EncryptedFileStore({ path, passphrase: 'correct horse battery staple', argon: FAST });
  await b.unlock();
  assert.equal(await b.get({ key: 'scramble:webdav' }), 'bridge-pw');

  await b.delete({ key: 'scramble:webdav' });
  assert.equal(await b.get({ key: 'scramble:webdav' }), null);

  rmSync(join(path, '..'), { recursive: true, force: true });
});

test('unlock() without createIfMissing on a missing file throws (no silent empty keystore)', async () => {
  const path = tmpKeystore();
  const s = new EncryptedFileStore({ path, passphrase: 'x', argon: FAST });
  await assert.rejects(() => s.unlock(), /Keystore not found/);
  rmSync(join(path, '..'), { recursive: true, force: true });
});

test('concurrent set() calls do not race/corrupt the keystore', async () => {
  const path = tmpKeystore();
  const s = new EncryptedFileStore({ path, passphrase: 'pw', argon: FAST, createIfMissing: true });
  await s.unlock();

  // Fire many overlapping writes without awaiting between them — this used to race on a shared
  // fixed tmp filename and could silently drop keys or throw ENOENT on rename().
  const N = 20;
  await Promise.all(Array.from({ length: N }, (_, i) => s.set({ key: `k${i}` }, `v${i}`)));

  const keys = (await s.list()).map((r) => r.key).sort();
  assert.deepEqual(
    keys,
    Array.from({ length: N }, (_, i) => `k${i}`).sort(),
  );
  for (let i = 0; i < N; i++) {
    assert.equal(await s.get({ key: `k${i}` }), `v${i}`);
  }

  // And a fresh instance reading the file back sees exactly the same, fully-persisted state.
  const reopened = new EncryptedFileStore({ path, passphrase: 'pw', argon: FAST });
  await reopened.unlock();
  assert.deepEqual((await reopened.list()).map((r) => r.key).sort(), keys);

  rmSync(join(path, '..'), { recursive: true, force: true });
});

test('rejects a wrong passphrase with WrongPassphraseError', async () => {
  const path = tmpKeystore();
  const a = new EncryptedFileStore({ path, passphrase: 'right', argon: FAST, createIfMissing: true });
  await a.unlock();
  await a.set({ key: 'k' }, 'v');

  const b = new EncryptedFileStore({ path, passphrase: 'wrong', argon: FAST });
  await assert.rejects(() => b.unlock(), WrongPassphraseError);

  rmSync(join(path, '..'), { recursive: true, force: true });
});

test('operations on a locked store throw SecretStoreLockedError', async () => {
  const path = tmpKeystore();
  const s = new EncryptedFileStore({ path, passphrase: 'x', argon: FAST });
  await assert.rejects(() => s.get({ key: 'k' }), SecretStoreLockedError); // never unlocked
  rmSync(join(path, '..'), { recursive: true, force: true });
});

test('a tampered ciphertext fails authentication', async () => {
  const path = tmpKeystore();
  const a = new EncryptedFileStore({ path, passphrase: 'pw', argon: FAST, createIfMissing: true });
  await a.unlock();
  await a.set({ key: 'k' }, 'v');

  // Flip a byte in the stored ciphertext; AEAD must reject it on the next unlock.
  const file = JSON.parse(readFileSync(path, 'utf8')) as { ct: string };
  const ctBuf = Buffer.from(file.ct, 'base64');
  ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff;
  file.ct = ctBuf.toString('base64');
  writeFileSync(path, JSON.stringify(file));

  const b = new EncryptedFileStore({ path, passphrase: 'pw', argon: FAST });
  await assert.rejects(() => b.unlock(), WrongPassphraseError);

  rmSync(join(path, '..'), { recursive: true, force: true });
});

test('an out-of-range argon param in the file header is rejected before key derivation (DoS guard)', async () => {
  const path = tmpKeystore();
  const a = new EncryptedFileStore({ path, passphrase: 'pw', argon: FAST, createIfMissing: true });
  await a.unlock();
  await a.set({ key: 'k' }, 'v');

  const file = JSON.parse(readFileSync(path, 'utf8')) as { argon: KdfParams };
  file.argon = { t: 2, m: 999_999_999, p: 1 }; // absurd memory cost — must be rejected, not run
  writeFileSync(path, JSON.stringify(file));

  const b = new EncryptedFileStore({ path, passphrase: 'pw', argon: FAST });
  const start = Date.now();
  await assert.rejects(() => b.unlock(), WrongPassphraseError);
  // Must fail fast — proves the KDF was never invoked with the oversized params.
  assert.ok(Date.now() - start < 2000, 'rejection should be near-instant, not after a huge KDF run');

  rmSync(join(path, '..'), { recursive: true, force: true });
});

test('the constructor rejects out-of-range custom argon params', () => {
  const path = tmpKeystore();
  assert.throws(() => new EncryptedFileStore({ path, passphrase: 'pw', argon: { t: 999, m: 8192, p: 1 } }));
  rmSync(join(path, '..'), { recursive: true, force: true });
});
