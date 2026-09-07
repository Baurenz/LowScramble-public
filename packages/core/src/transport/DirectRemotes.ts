/**
 * Direct-target-aware rclone remote definitions — the `DirectTarget` counterpart to
 * `RcloneRemotes.ts`. Same pure-function discipline: nothing here spawns, touches disk, or logs.
 *
 * Unlike a vault's crypt-over-webdav-bridge remote, a direct target's remote has no base/layering —
 * it is one `sftp` remote per target, talking straight to the target's own SSH server. No bridge,
 * no Scramble account, and (for v1) no client-side crypt layer on top.
 */

import {
  assertValidRemoteName,
  buildRemoteEnv,
  sftpRemote,
  type RcloneRemoteDef,
} from '../rclone/env.js';
import type { DirectTarget } from '../direct/types.js';

/**
 * Derive a legal rclone remote name from a direct-target UUID — same shape as
 * `remoteNameForVault`, with a `d_` prefix so the two id spaces can never collide even if a vault
 * and a direct target were ever given the same UUID.
 */
export function remoteNameForDirectTarget(targetId: string): string {
  const name = `d_${targetId.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  assertValidRemoteName(name);
  return name;
}

export interface DirectTargetRemoteEnv {
  /** The `RCLONE_CONFIG_*` map to spawn rclone with. No secrets in it — key auth is a file path. */
  env: Record<string, string>;
  /** rclone remote name for this target, e.g. `d_9f1c...`. */
  remoteName: string;
}

/** `RCLONE_CONFIG_*` pairs for one direct target's `sftp` remote. */
export function buildDirectTargetRemoteEnv(target: DirectTarget): DirectTargetRemoteEnv {
  const remoteName = remoteNameForDirectTarget(target.id);
  const def: RcloneRemoteDef = sftpRemote({
    host: target.host,
    user: target.sshUser,
    ...(target.port !== undefined ? { port: target.port } : {}),
    keyFile: target.sshKeyPath,
    ...(target.knownHostsFile !== undefined ? { knownHostsFile: target.knownHostsFile } : {}),
  });
  return { env: buildRemoteEnv({ [remoteName]: def }), remoteName };
}

// Composing `<remoteName>:<subpath>` for a direct target reuses `RcloneRemotes.ts`'s
// `vaultFsSpec` as-is — it only cares about a remote *name*, not what kind of remote it is, and
// `SyncEngine.ts` already calls it unconditionally for every job. No direct-specific wrapper needed.
