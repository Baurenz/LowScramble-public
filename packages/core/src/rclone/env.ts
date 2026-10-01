/**
 * Building `rclone rcd`'s environment: remote definitions injected purely as `RCLONE_CONFIG_*`
 * variables, so the daemon runs with **no `rclone.conf` at all** and no secret ever touches disk
 * (ADR-0002/0003, `SECURITY.md`).
 *
 * Everything in this file is a pure function of its inputs — the transport track builds on these
 * directly, and they are unit-tested without spawning anything.
 *
 * ## Verified live against rclone v1.74.4 (2026-07-22)
 *
 * - `rclone rcd --config=` runs with **no config file**: `config/paths` reports `"config": ""`.
 * - Remotes defined only through `RCLONE_CONFIG_<NAME>_*` are fully usable — `config/listremotes`
 *   listed them and a `sync/copy` into an env-only `crypt` remote produced real ciphertext on
 *   disk.
 * - `config/listremotes` returns those names **lower-cased** (`RCLONE_CONFIG_VAULTX_*` →
 *   `"vaultx"`), which is why {@link assertValidRemoteName} restricts names to lower-case.
 *
 * ## The password gotcha
 *
 * rclone treats an env-injected password as **already obscured**. These builders therefore take
 * obscured values (produce them with {@link import('./obscure.js').obscure}) and refuse anything
 * that clearly is not one.
 */

import type { CryptOptions } from '../vaults/types.js';
import { assertObscured } from './obscure.js';

/** A remote defined entirely by environment variables. `parameters` keys are rclone option names. */
export interface RcloneRemoteDef {
  /** rclone backend type, e.g. `webdav`, `crypt`. */
  type: string;
  /** rclone option names as they appear in `rclone.conf` (e.g. `filename_encryption`). */
  parameters: Record<string, string>;
}

/**
 * Remote names must survive a round trip through an environment-variable name, which cannot
 * contain `-`, `.` or `:`, and through `config/listremotes`, which lower-cases them. Restricting
 * to `[a-z0-9_]` (starting with a letter or digit) makes the mapping unambiguous in both
 * directions — two remotes can never collide after normalisation.
 */
const REMOTE_NAME_RE = /^[a-z0-9][a-z0-9_]*$/;

export function assertValidRemoteName(name: string): void {
  if (!REMOTE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid rclone remote name ${JSON.stringify(name)}: must match ${String(REMOTE_NAME_RE)} ` +
        `(env-var-safe, and rclone lower-cases remote names defined via the environment).`,
    );
  }
}

/**
 * Derive a legal remote name from a vault UUID. UUIDs contain `-`, which is illegal in an env var
 * name, so it becomes `_`; the `v` prefix keeps the name from ever starting with a digit-only
 * shape that could be confused with a path.
 */
export function remoteNameForVault(vaultId: string): string {
  const name = `v_${vaultId.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  assertValidRemoteName(name);
  return name;
}

/**
 * `RCLONE_CONFIG_<REMOTE>_<OPTION>` — both parts upper-cased, `-` normalised to `_` (rclone's own
 * convention for env-defined remotes).
 */
export function rcloneEnvKey(remote: string, option: string): string {
  assertValidRemoteName(remote);
  const opt = option.trim().replace(/-/g, '_');
  if (!/^[A-Za-z0-9_]+$/.test(opt)) {
    throw new Error(`Invalid rclone option name ${JSON.stringify(option)}`);
  }
  return `RCLONE_CONFIG_${remote.toUpperCase()}_${opt.toUpperCase()}`;
}

/**
 * Flatten a set of remote definitions into the env map handed to `rclone rcd`.
 *
 * The returned object is a plain `Record<string, string>` whose values include obscured vault
 * passwords — never log it, never spread it into an error message.
 */
export function buildRemoteEnv(remotes: Record<string, RcloneRemoteDef>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, def] of Object.entries(remotes)) {
    assertValidRemoteName(name);
    env[rcloneEnvKey(name, 'type')] = def.type;
    for (const [option, value] of Object.entries(def.parameters)) {
      env[rcloneEnvKey(name, option)] = value;
    }
  }
  return env;
}

export interface WebdavRemoteInput {
  /** Bridge URL, e.g. `http://127.0.0.1:1900/`. */
  url: string;
  user: string;
  /** **Obscured** password — see the module docs. */
  obscuredPass: string;
  /** rclone's `vendor` hint. `other` is correct for the scramble-cli bridge. */
  vendor?: string;
}

/**
 * Which characters rclone must escape before handing a filename to the Scramble bridge.
 *
 * rclone's `webdav` backend defaults to `identity` — no escaping at all — for every vendor except
 * `sharepoint-ntlm` (verified against v1.74.4: `rclone config providers` names `identity` as the
 * default for `vendor: other`, which is what {@link webdavRemote} sends). Scramble's own server
 * enforces NTFS-style name rules underneath its WebDAV surface, so an unescaped `identity` remote
 * lets rclone hand it a `:`, `|` or `"` and the upload is refused outright — `Upload file failed:
 * File name contains invalid characters` — with **no retry that could ever succeed**, discovered
 * live 2026-09-08 on real DJ-set filenames (`Aysun - PREMIERE | Aysun - ...`).
 *
 * This is `sharepoint-ntlm`'s own default set — the preset rclone ships for exactly this class of
 * backend — not a hand-rolled escape scheme: rclone substitutes each forbidden character for a
 * lookalike in a Unicode private range and reverses the substitution transparently on every list/
 * read, so the ORIGINAL name is exactly what comes back through rclone (a live two-way sync, a
 * browse, a restore) with no side-table to keep in sync and no way for it to drift. The one honest
 * caveat: the Scramble WEB APP is not rclone, so a name that needed escaping shows the substituted
 * lookalike character there, not the original byte-for-byte name — cosmetic only, and irrelevant to
 * anything that goes back through LowScramble itself.
 */
export const WEBDAV_ENCODING =
  'Slash,LtGt,DoubleQuote,Colon,Question,Asterisk,Pipe,Hash,Percent,BackSlash,Del,Ctl,' +
  'LeftSpace,LeftTilde,RightSpace,RightPeriod,InvalidUtf8';

/**
 * Names the Scramble bridge cannot store at all, excluded from every Scramble-bound sync.
 *
 * {@link WEBDAV_ENCODING} handles the ASCII punctuation Scramble refuses. This is the OTHER class,
 * which no rclone encoding token covers (verified against `rclone convmv --help`'s full mask list):
 * any code point outside the Basic Multilingual Plane — emoji, mathematical alphanumerics, the
 * things SoundCloud/YouTube titles are full of. The bridge accepts the upload and then cannot find
 * the object under that name, so rclone reports `Failed to copy: object not found` and retries the
 * same bytes three times per run, every run, forever. Measured live 2026-09-22: 181 MiB re-sent
 * per attempt for two files, ~1.3 GB of the day's allowance burned in 2.5 h on uploads that could
 * never land, plus a "sync job failed" notification each time.
 *
 * Why an exclude and not a rename: rclone's `--name-transform command=` (the only reversible
 * transform that could touch ONLY these characters) execs one process per path segment — ~15k
 * spawns per run of this library, every 15 min — and accepts a bare program path with no
 * arguments (verified: `command=node script.mjs` never invoked the script). Renaming on disk would
 * break every DJ-database link to the file and be propagated by the two-way NAS mirror. So these
 * files stay off the Scramble file-sync copy only — they are still in the SFTP mirror (which stores
 * such names fine) and in the restic restore points (content-addressed, names never reach WebDAV).
 *
 * Two patterns on purpose. rclone anchors a `{{regex}}` filter as `(^|/)(…)$`, i.e. a whole path
 * segment, so the `.*` on both sides is what makes it "contains". The `/**` form is what turns it
 * into a DIRECTORY rule as well — without it an astral-named folder is still created empty by
 * backup mode's `--create-empty-src-dirs` and fails on the MKCOL instead. Both verified live with
 * `--dump filters` and a local↔local sync: astral files and dirs skipped, `Café 写真 ：` (BMP)
 * untouched.
 */
export const WEBDAV_UNSYNCABLE_NAME_EXCLUDES: readonly string[] = [
  String.raw`{{.*[\x{10000}-\x{10FFFF}].*}}`,
  String.raw`{{.*[\x{10000}-\x{10FFFF}].*}}/**`,
];

/** The base remote: the local `scramble-cli webdav` bridge. */
export function webdavRemote(input: WebdavRemoteInput): RcloneRemoteDef {
  assertObscured(input.obscuredPass, 'webdav bridge password');
  return {
    type: 'webdav',
    parameters: {
      url: input.url,
      vendor: input.vendor ?? 'other',
      user: input.user,
      pass: input.obscuredPass,
      encoding: WEBDAV_ENCODING,
    },
  };
}

export interface CryptRemoteInput {
  /**
   * The remote this vault's crypt layer sits on top of, including the path *inside* it —
   * e.g. `base:/vaults/photos` (matches `Vault.scrambleRemotePath`).
   */
  remote: string;
  /** **Obscured** vault passphrase. */
  obscuredPassword: string;
  /** **Obscured** salt/password2. Omit for a salt-less vault. */
  obscuredPassword2?: string;
  crypt: CryptOptions;
}

/** One unlocked vault's client-side encryption layer (ADR-0002). */
export function cryptRemote(input: CryptRemoteInput): RcloneRemoteDef {
  assertObscured(input.obscuredPassword, 'vault crypt password');
  if (input.obscuredPassword2 !== undefined) {
    assertObscured(input.obscuredPassword2, 'vault crypt password2');
  }
  return {
    type: 'crypt',
    parameters: {
      remote: input.remote,
      password: input.obscuredPassword,
      ...(input.obscuredPassword2 !== undefined ? { password2: input.obscuredPassword2 } : {}),
      filename_encryption: input.crypt.filenameEncryption,
      directory_name_encryption: String(input.crypt.directoryNameEncryption),
    },
  };
}

/**
 * A vault that adds **no** client-side encryption layer of its own: just a name pointing at a path
 * inside the base remote, so rclone talks plain WebDAV to the bridge and Scramble Cloud's own E2E
 * encryption is the only (and entirely sufficient) protection — ADR-0014.
 *
 * `alias` is used rather than addressing `scramble:<path>` directly so that every vault, encrypted
 * or not, is still reachable as `<remoteName>:<subpath>`. That keeps the sync engine, `args.ts`,
 * `ConflictStore` and the whole job pipeline written against exactly one shape of remote.
 */
export function aliasRemote(remote: string): RcloneRemoteDef {
  return { type: 'alias', parameters: { remote } };
}

export interface SftpRemoteInput {
  host: string;
  user: string;
  /** Default 22. */
  port?: number;
  /**
   * Absolute path to an SSH private key file. rclone's `sftp` backend authenticates explicitly with
   * this — it does not do OpenSSH's own default-key or agent discovery.
   */
  keyFile: string;
  /**
   * Absolute path to a `known_hosts`-format file pinning this host's key(s). Set this explicitly
   * rather than rely on rclone's own default host-key handling.
   *
   * **Must contain every host-key algorithm the server offers, not just one it happens to have
   * used with a different SSH client.** Verified live 2026-08-15: a file with only the `ed25519`
   * entry OpenSSH had already trusted for a host still failed rclone's sftp connection with
   * `knownhosts: key mismatch`, because rclone's Go SSH client negotiated a different algorithm.
   * Capture with `ssh-keyscan -t rsa,ecdsa,ed25519 <host>`, not a single-algorithm scan.
   */
  knownHostsFile?: string;
}

/**
 * A direct SSH/SFTP remote — no Scramble Cloud involved, no bridge. Used for syncing straight to
 * the user's own hardware (a NAS, a home server) over Tailscale.
 *
 * Unlike {@link webdavRemote}'s password, the key file is a plain path on disk, not a secret value
 * injected through the environment — so no obscuring applies here.
 *
 * ## `disable_hashcheck` is mandatory here, and it is a DATA-LOSS guard, not a tuning knob
 *
 * rclone's sftp backend verifies an upload by running `md5sum <path>` **as an SSH shell command**.
 * That silently assumes the shell sees the same filesystem at the same path the SFTP subsystem does
 * — and on a Synology DSM (the canonical target for this feature) it does not: SFTP is rooted at the
 * volume root and exposes shares as top-level entries (`Laurenz/x`), while the shell sees the real
 * tree (`/volume1/Laurenz/x`). So `md5sum` reports *No such file or directory*, rclone reads the
 * empty result back as the destination hash, compares it against the source's real md5, and
 * concludes:
 *
 * ```
 * ERROR : <file>.partial: corrupted on transfer: md5 hashes differ src(…) "438b1cad…" vs dst(…) ""
 * INFO  : <file>.partial: Removing failed copy
 * ```
 *
 * **It then deletes the file it just uploaded.** Every file, every run, for ever — and because
 * rclone reports it as a per-file transfer error rather than a connection failure, the run keeps
 * going and looks busy the whole time. Found live 2026-08-26 after `C:\PRIMARY_SHARE` had been
 * "syncing" to the NAS for days: 2.9 GB transferred, **352 errors, 0 files completed**, and a
 * destination holding nothing but an empty directory skeleton and a churn of `.partial` files.
 * Reproduced in one command with a 47-byte file, and fixed by this parameter alone.
 *
 * Unconditional rather than a per-target option, because a target where it *would* be safe cannot be
 * detected without already knowing the server's shell-vs-SFTP path mapping — the very thing that
 * differs. What is given up is small and what it buys is large: rclone falls back to size+modtime,
 * which is the same comparison this codebase already relies on to decide what to skip (see
 * `sync/args.ts` — no `--checksum`/`--size-only` is ever emitted), and SSH already MACs every packet,
 * so transport corruption is not what this check was protecting against.
 */
export function sftpRemote(input: SftpRemoteInput): RcloneRemoteDef {
  return {
    type: 'sftp',
    parameters: {
      host: input.host,
      user: input.user,
      ...(input.port !== undefined ? { port: String(input.port) } : {}),
      key_file: input.keyFile,
      ...(input.knownHostsFile !== undefined ? { known_hosts_file: input.knownHostsFile } : {}),
      // Never remove without reading the block above — this is what stops rclone deleting uploads.
      disable_hashcheck: 'true',
    },
  };
}

/**
 * Compose the complete child environment for `rclone rcd`.
 *
 * **Every inherited `RCLONE_*` variable is dropped.** An ambient `RCLONE_CONFIG`,
 * `RCLONE_CONFIG_PASS` or a stray `RCLONE_CONFIG_<SOMETHING>_*` from the user's shell would
 * otherwise silently redefine a remote or re-enable a config file underneath us — the daemon must
 * be the sole author of rclone's view of the world.
 *
 * @param remoteEnv output of {@link buildRemoteEnv}
 * @param extra additional non-secret variables (e.g. `RCLONE_RC_USER`)
 * @param base environment to inherit from; defaults to `process.env`
 */
export function buildRcloneEnv(
  remoteEnv: Record<string, string>,
  extra: Record<string, string> = {},
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith('RCLONE_')) continue;
    env[key] = value;
  }
  return { ...env, ...remoteEnv, ...extra };
}
