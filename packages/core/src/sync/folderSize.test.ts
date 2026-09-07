import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { folderSize } from './folderSize.js';

async function tree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'lowscramble-size-'));
  await writeFile(join(root, 'a.bin'), Buffer.alloc(1000));
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'sub', 'b.bin'), Buffer.alloc(2500));
  await mkdir(join(root, 'sub', 'deep'));
  await writeFile(join(root, 'sub', 'deep', 'c.bin'), Buffer.alloc(500));
  return root;
}

void test('sums every file in the tree, at any depth', async () => {
  const root = await tree();
  try {
    const size = await folderSize(root);
    assert.equal(size?.bytes, 4000);
    assert.equal(size?.files, 3);
    assert.equal(size?.complete, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('the junk names the sync itself always excludes are not counted', async () => {
  const root = await tree();
  try {
    await writeFile(join(root, '.DS_Store'), Buffer.alloc(9999));
    await writeFile(join(root, 'Thumbs.db'), Buffer.alloc(9999));
    const size = await folderSize(root);
    // Unchanged from the previous test — the two junk files are skipped, not added.
    assert.equal(size?.bytes, 4000);
    assert.equal(size?.files, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('an unreadable or missing root is UNKNOWN, never zero', async () => {
  // Zero would render as "0 % cloned" for a folder that may be fully backed up — the reading has to
  // be absent instead, so the GUI shows nothing at all.
  assert.equal(await folderSize(join(tmpdir(), 'lowscramble-does-not-exist-xyz')), undefined);
});

void test('a file path is not a folder — also UNKNOWN', async () => {
  const root = await tree();
  try {
    assert.equal(await folderSize(join(root, 'a.bin')), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('hitting the time budget reports complete:false with a partial sum, not a wrong total', async () => {
  const root = await tree();
  try {
    // A clock that jumps past the budget on its second read: the walk starts, then gives up.
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls > 1 ? 1_000_000 : 0;
    };
    const size = await folderSize(root, { budgetMs: 10, now });
    assert.equal(size?.complete, false, 'must admit it did not finish');
    assert.ok((size?.bytes ?? 0) <= 4000, 'a partial sum is a lower bound, never an over-count');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('the entry cap also reports complete:false', async () => {
  const root = await tree();
  try {
    const size = await folderSize(root, { maxEntries: 1 });
    assert.equal(size?.complete, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test('symlinks are not followed — no double counting, no cycles', async (t) => {
  const root = await tree();
  try {
    try {
      // A link pointing back at the root would recurse for ever if followed.
      await symlink(root, join(root, 'loop'), 'dir');
    } catch {
      // Windows needs elevation or developer mode for symlinks; nothing to prove if we cannot make one.
      t.skip('cannot create a symlink on this machine');
      return;
    }
    const size = await folderSize(root, { budgetMs: 5000 });
    assert.equal(size?.bytes, 4000, 'the linked copy must not be counted again');
    assert.equal(size?.complete, true, 'and it must not spin until the budget runs out');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
