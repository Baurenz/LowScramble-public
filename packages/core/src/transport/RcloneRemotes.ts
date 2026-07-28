/**
 * Vault-aware rclone remote definitions — the layer that turns "these vaults are unlocked" into
 * the `RCLONE_CONFIG_*` environment map `RcloneDaemon` spawns rclone with.
 *
 * Everything here is a **pure function**. Nothing spawns, nothing touches disk, nothing logs. That
 * matters: the values this module produces are obscured vault passwords, and the only way to keep
 * them out of a log file forever is for the code that builds them to have no logging in it at all.
 *
 * ## Relationship to `../rclone/env.ts`
 *
 * `../rclone/env.ts` owns the *mechanical* layer — one remote definition → env-var key/value pairs,
 * name validation, `RCLONE_*` scrubbing. This module owns the *domain* layer: the base Scramble
 * bridge remote, one `crypt` remote per unlocked vault layered over it, and the collision checks
 * that a set of vaults needs but a single remote does not. It deliberately does not reimplement any
 * of that mechanism.
 *
 * ## Obscuring (and why we do NOT shell out to `rclone obscure`)
 *
 * rclone treats an env-injected password as **already obscured** (`CODEBASE.md` gotcha), so every
 * password here is the `rclone obscure` form. The obvious way to produce it is
 * `rclone obscure <passphrase>` — which puts the passphrase in argv, world-readable through
 * `/proc/<pid>/cmdline`. `rclone obscure -` does read the first line of stdin (verified live
 * against rclone v1.74.4, 2026-07-22), so the argv leak is avoidable — but the encoding is a
 * documented, fixed, public AES-CTR transform, so the safest option is not to spawn anything at
 * all. {@link obscure} does it in-process; it was verified round-trip against the real binary in
 * **both** directions (`rclone reveal <ours>` and `reveal(<rclone's>)`). See `../rclone/obscure.ts`.
 *
 * ## Verified live against rclone v1.74.4 (2026-07-22)
 *
 * - A remote defined purely through `RCLONE_CONFIG_<NAME>_*` needs no config file at all.
 * - `config/listremotes` returns env-defined names **lower-cased**, which is why remote names are
 *   restricted to `[a-z0-9_]` — see {@link assertValidRemoteName}.
 */

import type { CryptOptions } from '../vaults/types.js';
import {
  aliasRemote,
  assertValidRemoteName,
  buildRemoteEnv,
  cryptRemote,
  remoteNameForVault,
  webdavRemote,
  type RcloneRemoteDef,
} from '../rclone/env.js';
import { obscure } from '../rclone/obscure.js';

export { assertValidRemoteName, remoteNameForVault, obscure };
export type { RcloneRemoteDef };

/** Name of the base `webdav` remote pointing at the local `scramble-cli webdav` bridge. */
export const DEFAULT_BASE_REMOTE_NAME = 'scramble';

export interface BaseRemoteInput {
  /** Bridge URL, e.g. `http://127.0.0.1:1900/`. Loopback only — see `BridgeSupervisor`. */
  url: string;
  /** Basic-auth user the bridge was started with (`scramble-cli webdav -u`, default `admin`). */
  user: string;
  /** **Obscured** bridge password — produce it with {@link obscure}, never pass the raw one. */
  obscuredPass: string;
  /** rclone `vendor` hint; `other` is correct for the Scramble bridge. */
  vendor?: string;
}

/**
 * `RCLONE_CONFIG_*` pairs for the base remote — the local WebDAV bridge to Scramble Cloud.
 *
 * @param name remote name; must already satisfy {@link assertValidRemoteName}
 */
export function baseRemoteEnv(name: string, input: BaseRemoteInput): Record<string, string> {
  assertValidRemoteName(name);
  return buildRemoteEnv({ [name]: baseRemoteDef(input) });
}

/** The definition behind {@link baseRemoteEnv}, for callers composing a larger remote set. */
export function baseRemoteDef(input: BaseRemoteInput): RcloneRemoteDef {
  return webdavRemote({
    url: input.url,
    user: input.user,
    obscuredPass: input.obscuredPass,
    ...(input.vendor !== undefined ? { vendor: input.vendor } : {}),
  });
}

export interface VaultCryptRemoteInput {
  /** Name of the remote this vault sits on top of, e.g. `scramble`. */
  baseRemote: string;
  /** Vault root inside the base remote (`Vault.scrambleRemotePath`), e.g. `/vaults/photos`. */
  remotePath: string;
  /** **Obscured** vault passphrase. */
  obscuredPassword: string;
  /** **Obscured** salt (`password2`). Omit for a salt-less vault. */
  obscuredPassword2?: string;
  crypt: CryptOptions;
}

/**
 * `RCLONE_CONFIG_*` pairs for one unlocked vault: a `crypt` remote layered over `baseRemote` at
 * `remotePath` (ADR-0002's second encryption layer, keyed by a secret we control).
 */
export function vaultCryptRemoteEnv(
  name: string,
  input: VaultCryptRemoteInput,
): Record<string, string> {
  assertValidRemoteName(name);
  return buildRemoteEnv({ [name]: vaultCryptRemoteDef(input) });
}

/** The definition behind {@link vaultCryptRemoteEnv}. */
export function vaultCryptRemoteDef(input: VaultCryptRemoteInput): RcloneRemoteDef {
  return cryptRemote({
    remote: joinRemotePath(input.baseRemote, input.remotePath),
    obscuredPassword: input.obscuredPassword,
    ...(input.obscuredPassword2 !== undefined
      ? { obscuredPassword2: input.obscuredPassword2 }
      : {}),
    crypt: input.crypt,
  });
}

/**
 * Compose `<remote>:<path>` the way rclone expects it, with the path normalised and validated.
 *
 * The validation is the point. rclone's remote syntax is not a filesystem path — `:` starts a
 * backend spec and `,` separates connection-string options, so a vault path containing either
 * would silently redefine which backend (and with which options) the crypt layer sits on. `..` is
 * rejected for the ordinary reason: a vault must not be able to address anything above its own
 * root inside the Scramble account.
 *
 * @returns `scramble:vaults/photos`, or `scramble:` when the vault is the remote's root.
 */
export function joinRemotePath(baseRemote: string, remotePath: string): string {
  assertValidRemoteName(baseRemote);
  const normalised = normaliseRemotePath(remotePath);
  return `${baseRemote}:${normalised}`;
}

/** Normalise a vault path: no leading/trailing/duplicate slashes, no traversal, no rclone syntax. */
export function normaliseRemotePath(remotePath: string): string {
  if (remotePath.includes('\0')) {
    throw new Error('Invalid vault remote path: contains a NUL byte');
  }
  if (remotePath.includes(':') || remotePath.includes(',')) {
    throw new Error(
      `Invalid vault remote path ${JSON.stringify(remotePath)}: ':' and ',' are rclone remote/` +
        `connection-string syntax and would redefine the backend this vault sits on.`,
    );
  }
  if (remotePath.includes('\\')) {
    throw new Error(
      `Invalid vault remote path ${JSON.stringify(remotePath)}: remote paths are '/'-separated ` +
        `even on Windows.`,
    );
  }
  const segments = remotePath.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..')) {
    throw new Error(
      `Invalid vault remote path ${JSON.stringify(remotePath)}: '..' would escape the vault root.`,
    );
  }
  return segments.join('/');
}

/** Fields shared by every vault remote, whichever encryption it uses. */
interface VaultRemoteBase {
  /** `Vault.id` — the remote name is derived from it, deterministically. */
  vaultId: string;
  /** `Vault.scrambleRemotePath`. */
  remotePath: string;
}

/**
 * A vault relying solely on Scramble Cloud's own end-to-end encryption (ADR-0014) — no client-side
 * layer, therefore **no key material of any kind** in this shape. That is the point of making it a
 * separate variant rather than an optional password: a `scramble` vault cannot carry a passphrase
 * even by accident, and `buildVaultRemoteEnv` cannot forget to look one up.
 */
export interface PlainVaultRemote extends VaultRemoteBase {
  encryption: 'scramble';
}

/** A vault whose crypt key is loaded in this process and may therefore be handed to rclone. */
export interface CryptVaultRemote extends VaultRemoteBase {
  encryption: 'passphrase';
  crypt: CryptOptions;
  /** **Obscured** vault passphrase, resolved from the `SecretStore` by the caller. */
  obscuredPassword: string;
  /** **Obscured** `password2`/salt, when the vault has one. */
  obscuredPassword2?: string;
}

/**
 * One vault ready to be turned into an rclone remote.
 *
 * Discriminated on `encryption` so the compiler — not a comment — guarantees that the plain variant
 * has no password field to leak and the crypt variant cannot be built without one.
 */
export type UnlockedVaultRemote = PlainVaultRemote | CryptVaultRemote;

export interface VaultRemoteEnvInput {
  base: BaseRemoteInput & {
    /** Base remote name. Default {@link DEFAULT_BASE_REMOTE_NAME}. */
    name?: string;
  };
  /** Every vault currently unlocked. A locked vault MUST NOT appear here. */
  vaults: readonly UnlockedVaultRemote[];
}

export interface VaultRemoteEnv {
  /**
   * The `RCLONE_CONFIG_*` map to spawn rclone with. **Contains obscured passwords — never log it,
   * never spread it into an error message, never persist it.**
   */
  env: Record<string, string>;
  /** Name of the base webdav remote. */
  baseRemote: string;
  /** `vaultId` → crypt remote name, e.g. `v_9f1c…`. Non-secret; safe to log. */
  remoteNames: Record<string, string>;
}

/**
 * Build the complete remote environment for a set of unlocked vaults.
 *
 * Named `buildVaultRemoteEnv` rather than `buildRemoteEnv` on purpose: `../rclone/env.ts` already
 * exports a `buildRemoteEnv(remotes)` with different semantics (a flat definition-map flattener),
 * and two same-named functions with different inputs in one package is a defect waiting to happen.
 *
 * Because rclone reads its environment once at exec, the result is only ever consumed by
 * `RcloneDaemon.restartWithEnv()` — unlocking or locking a vault means restarting rclone.
 */
export function buildVaultRemoteEnv(input: VaultRemoteEnvInput): VaultRemoteEnv {
  const baseRemote = input.base.name ?? DEFAULT_BASE_REMOTE_NAME;
  assertValidRemoteName(baseRemote);

  const remotes: Record<string, RcloneRemoteDef> = { [baseRemote]: baseRemoteDef(input.base) };
  const remoteNames: Record<string, string> = {};
  const seenVaultIds = new Set<string>();

  for (const vault of input.vaults) {
    if (seenVaultIds.has(vault.vaultId)) {
      throw new Error(`Duplicate vault id ${JSON.stringify(vault.vaultId)} in the unlocked set`);
    }
    seenVaultIds.add(vault.vaultId);

    const name = remoteNameForVault(vault.vaultId);
    if (name === baseRemote || remotes[name] !== undefined) {
      // Two distinct vault ids can normalise to the same remote name (rclone lower-cases and we
      // fold non-alphanumerics to `_`). Silently letting the second win would point one vault's
      // sync jobs at the other vault's key — a data-loss-grade mix-up, so refuse instead.
      throw new Error(
        `rclone remote name collision on ${JSON.stringify(name)} for vault ` +
          `${JSON.stringify(vault.vaultId)}; refusing to build an ambiguous environment.`,
      );
    }

    remotes[name] =
      vault.encryption === 'scramble'
        ? // No layer of ours: the vault name is simply an alias for its path inside the bridge
          // remote, so Scramble Cloud's own E2E encryption is the only one in play (ADR-0014).
          aliasRemote(joinRemotePath(baseRemote, vault.remotePath))
        : vaultCryptRemoteDef({
            baseRemote,
            remotePath: vault.remotePath,
            obscuredPassword: vault.obscuredPassword,
            ...(vault.obscuredPassword2 !== undefined
              ? { obscuredPassword2: vault.obscuredPassword2 }
              : {}),
            crypt: vault.crypt,
          });
    remoteNames[vault.vaultId] = name;
  }

  return { env: buildRemoteEnv(remotes), baseRemote, remoteNames };
}

/**
 * Address a path inside a vault's crypt remote, e.g. `v_abc:photos/2026`.
 *
 * The sync engine hands these strings to `sync/bisync` and friends as `srcFs`/`dstFs`.
 */
export function vaultFsSpec(remoteName: string, subpath = ''): string {
  return joinRemotePath(remoteName, subpath);
}
