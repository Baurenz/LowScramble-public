/**
 * @lowscramble/core — the shared engine.
 *
 * Consumed by @lowscramble/daemon (headless), @lowscramble/cli, and (in-process on desktop)
 * the Electron app. Contains no UI and no transport-specific server code.
 */

// Domain model
export * from './vaults/types.js';
export * from './settings/types.js';
export * from './direct/types.js';
export * from './backup/types.js';

// Settings persistence + the vault/folder-pair model
export * from './settings/paths.js';
export * from './settings/atomicWrite.js';
export * from './settings/guards.js';
export * from './settings/migrations.js';
export * from './settings/SettingsStore.js';
export * from './vaults/validation.js';
export * from './vaults/VaultManager.js';
export * from './direct/DirectTargetManager.js';
export * from './backup/MachineBackupManager.js';
export * from './backup/proof.js';

// Capabilities (interfaces now; implementations land in Phase 1/2)
export * from './secrets/SecretStore.js';
export * from './secrets/EncryptedFileStore.js';
export * from './secrets/OsKeychainStore.js';
export * from './secrets/factory.js';
export * as transport from './transport/index.js';
export * as sync from './sync/index.js';
export * as process from './process/index.js';
export * as network from './network/index.js';
export * as rclone from './rclone/index.js';
// Event-triggered sync for direct pairs (watcher, hint session, after-change hook). Namespaced: it
// carries generic names (`Backoff`, `Debouncer`) that must not collide in the flat namespace.
export * as directEvents from './direct/events/index.js';
// Namespaced rather than flat: `buildBackupArgs` here builds a *restic* argv, and `sync`'s builds
// an rclone one. Two same-named exporters in one flat namespace is a defect waiting to happen.
export * as restic from './backup/ResticRunner.js';
export * as resticRestore from './backup/ResticRestore.js';
export * as systemLayout from './backup/systemLayout.js';
export * as rawBoot from './backup/rawBoot.js';
export * as shadowCopy from './backup/shadowCopy.js';
export * as remoteRestore from './backup/remoteRestore.js';
export * as imaging from './imaging/index.js';
export * as diag from './diag/index.js';
