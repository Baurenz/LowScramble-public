/**
 * Crash-safe config writes.
 *
 * A config file is rewritten in full on every change. Doing that with a plain `writeFile` means
 * there is a window in which the file is truncated-but-not-yet-rewritten; a power cut or an OOM
 * kill inside that window leaves the daemon with a zero-byte `device.json` — i.e. every folder
 * pair on the machine silently gone. So: write a fresh temp file in the *same directory* (rename
 * is only atomic within a filesystem), fsync it, then `rename()` over the target. A reader either
 * sees the whole old file or the whole new one, never a partial one.
 *
 * `fsync` on the file makes the *contents* durable before the rename; `fsync` on the *directory*
 * makes the rename itself durable. Skipping the second one is the classic ext4 mistake — the
 * rename can be reordered after a crash and leave the old inode in place. It is best-effort here
 * because some platforms (Windows) and some filesystems refuse to fsync a directory handle.
 */

import { randomBytes } from 'node:crypto';
import { chmod, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CONFIG_FILE_MODE } from './paths.js';

const IS_WINDOWS = process.platform === 'win32';

export interface AtomicWriteOptions {
  /** POSIX file mode. Default `0600` — config files may reference key handles. */
  mode?: number;
  /** Set false to skip the directory fsync (tests only; it is best-effort anyway). */
  fsyncDir?: boolean;
}

/**
 * Write `data` to `path` atomically.
 *
 * The temp file name is randomised: two concurrent writers with a fixed temp name would clobber
 * each other's half-written file and rename the wrong bytes into place. (The same bug was found
 * and fixed in `EncryptedFileStore` during the ADR-0003 review — see DECISIONS.md.)
 */
export async function writeFileAtomic(
  path: string,
  data: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const mode = options.mode ?? CONFIG_FILE_MODE;
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`);

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // 'wx' → fail if it somehow exists, so we can never write into someone else's temp file.
    handle = await open(tmp, 'wx', mode);
    await handle.writeFile(data, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;

    // open()'s mode is masked by umask; re-assert it explicitly.
    if (!IS_WINDOWS) await chmod(tmp, mode);

    await rename(tmp, path);
  } catch (err) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw err;
  }

  if (options.fsyncDir !== false) await fsyncDirectory(dir);
}

/** Best-effort directory fsync — makes the rename durable where the platform supports it. */
export async function fsyncDirectory(dir: string): Promise<void> {
  if (IS_WINDOWS) return; // opening a directory handle is not supported
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch {
    /* EINVAL/EISDIR/EPERM on some filesystems — durability is best-effort, not required */
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}

/**
 * Serialises async work onto a single chain.
 *
 * Two overlapping `saveDevice()` calls would each read the in-memory doc, apply their change and
 * write — last writer wins and the other change vanishes. Every mutation in `SettingsStore` goes
 * through one of these, so read-modify-write is effectively a critical section.
 */
export class AsyncQueue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn, fn);
    // Keep the chain alive after a rejection without turning it into an unhandled rejection.
    this.#tail = next.catch(() => undefined);
    return next;
  }

  /** Resolves once everything queued so far has settled. */
  async drain(): Promise<void> {
    await this.#tail;
  }
}
