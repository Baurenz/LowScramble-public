/**
 * Domain types the CLI needs, derived structurally from the control-API contract.
 *
 * Deliberately derived from `@lowscramble/ipc` rather than imported from `@lowscramble/core`:
 * the CLI is a *thin client over the wire contract* and should not grow a direct dependency on
 * the engine package. If the contract changes shape, these break at compile time — which is
 * exactly what we want.
 */
import type { ControlResultMap, VaultCreateInput } from '@lowscramble/ipc';

export type Vault = ControlResultMap['vault.list']['vaults'][number];
export type FolderPair = ControlResultMap['folder.add']['pair'];
export type VaultMode = VaultCreateInput['defaultMode'];
