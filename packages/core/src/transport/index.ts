/**
 * Transport layer — the local WebDAV bridge to Scramble Cloud, and the rclone remote definitions
 * layered over it.
 *
 *  - {@link BridgeSupervisor} (`./BridgeSupervisor.js`): supervises `scramble-cli webdav` on
 *    loopback, feeds it its password through the environment (never argv, never a file), and
 *    distinguishes "crashed" from "logged out" / "wrong password" so an authentication problem
 *    never becomes a restart storm.
 *  - `./RcloneRemotes.js`: pure builders producing the `RCLONE_CONFIG_*` environment — one base
 *    `webdav` remote pointing at the bridge, one `crypt` remote per unlocked vault on top of it.
 *    Nothing is ever written to `rclone.conf` (ADR-0002/0003).
 *  - `./BundlePatcher.js`: an optional, self-verifying performance patch applied to the user's own
 *    installed `scramble-cli` bundle before it is handed to `BridgeSupervisor` — see PERFORMANCE.md.
 *
 * The previously-stubbed constants `DEFAULT_BRIDGE_URL` / `DEFAULT_BRIDGE_USER` and the
 * `BridgeStatus` type still exist with the same names; they now live in `./BridgeSupervisor.js`
 * and are re-exported here.
 *
 * Every externally-observable fact these modules encode was verified against the real
 * `scramble-cli` 0.0.13 and rclone v1.74.4 on 2026-07-22; the specifics are in each file's header.
 */

export * from './BridgeSupervisor.js';
export * from './RcloneRemotes.js';
export * from './BundlePatcher.js';
export * from './FarmSupervisor.js';
export * from './BridgeFarmProxy.js';
export * from './DirectRemotes.js';
