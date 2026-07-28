/**
 * rclone's `obscure` / `reveal` encoding, reimplemented in-process.
 *
 * ## Why this exists
 *
 * rclone treats a password supplied through `RCLONE_CONFIG_<REMOTE>_PASSWORD` as **already
 * obscured** — the env var must hold the `rclone obscure` output, never the raw passphrase (see
 * `CODEBASE.md` gotchas). The obvious way to produce that is to shell out to `rclone obscure
 * <passphrase>`, which puts the vault passphrase **on a command line**, where every other user on
 * the box can read it out of `/proc/<pid>/cmdline` (`ps aux`). That is a direct violation of the
 * project's "a secret never leaves `packages/core/src/secrets/`" rule, so we do it in-process
 * instead: no subprocess, no argv, no temp file.
 *
 * ## Obscuring is NOT encryption
 *
 * The key below is a **public constant baked into every rclone binary** (`fs/config/obscure.go`).
 * Anyone with the ciphertext can reveal it. `obscure()` exists purely to satisfy rclone's wire
 * format — it provides **zero** confidentiality. Treat an obscured value with exactly the same
 * care as the plaintext: it is a secret, it belongs in the `SecretStore`, and it must never be
 * logged or written to a git-tracked file.
 *
 * Verified live against rclone v1.74.4 on 2026-07-22, in both directions:
 *   `rclone reveal "$(node -e 'obscure(...)')"` → plaintext, and
 *   `reveal("$(rclone obscure 'round-trip-check')")` → `round-trip-check`.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * rclone's fixed AES-256 key (`fs/config/obscure.go: cryptKey`). NOT a secret — it is compiled
 * into the public rclone binary and is only here so we can speak rclone's config format.
 */
const RCLONE_OBSCURE_KEY = Buffer.from([
  0x9c, 0x93, 0x5b, 0x48, 0x73, 0x0a, 0x55, 0x4d, 0x6b, 0xfd, 0x7c, 0x63, 0xc8, 0x86, 0xa9, 0x2b,
  0xd3, 0x90, 0x19, 0x8e, 0xb8, 0x12, 0x8a, 0xfb, 0xf4, 0xde, 0x16, 0x2b, 0x8b, 0x95, 0xf6, 0x38,
]);

const IV_BYTES = 16;

/**
 * Encode a plaintext password the way `rclone obscure` does: `base64url(iv || AES-256-CTR(iv))`,
 * unpadded. The result is what belongs in `RCLONE_CONFIG_<REMOTE>_PASSWORD`.
 */
export function obscure(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-ctr', RCLONE_OBSCURE_KEY, iv);
  const body = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return Buffer.concat([iv, body]).toString('base64url');
}

/**
 * Inverse of {@link obscure}. Used only for round-trip verification and by tests — the daemon
 * never needs to un-obscure a password at runtime.
 */
export function reveal(obscured: string): string {
  const raw = Buffer.from(obscured, 'base64url');
  if (raw.length < IV_BYTES) {
    throw new Error('Not an rclone-obscured value: too short to contain an IV');
  }
  const decipher = createDecipheriv('aes-256-ctr', RCLONE_OBSCURE_KEY, raw.subarray(0, IV_BYTES));
  return Buffer.concat([
    decipher.update(raw.subarray(IV_BYTES)),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Best-effort guard against the CODEBASE.md gotcha — a raw passphrase accidentally passed where
 * rclone expects an obscured one. It catches the *clearly* wrong cases (wrong charset, too short
 * to hold a 16-byte IV) and nothing more: a raw passphrase that happens to be long and
 * base64url-shaped is indistinguishable from a real obscured value, so this can never be a
 * complete check. **Produce obscured values with {@link obscure}; do not rely on this to catch a
 * mistake.**
 */
export function looksObscured(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  // base64url of >= 16 bytes needs >= 22 chars.
  return value.length >= 22;
}

/** Throws unless `value` passes {@link looksObscured}. Used by the remote-env builders. */
export function assertObscured(value: string, what: string): void {
  if (looksObscured(value)) return;
  throw new Error(
    `${what} does not look like an rclone-obscured password. rclone treats an env-injected ` +
      `password as already obscured — pass obscure(passphrase), not the raw passphrase.`,
  );
}
