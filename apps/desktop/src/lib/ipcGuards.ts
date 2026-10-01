/**
 * The runtime helpers from `@lowscramble/ipc`, imported from the package's Node-free LEAF.
 *
 * Importing them from the package ROOT pulls in `socketPath.js` — `node:path`, `node:fs`,
 * `node:os`, `node:net`, `node:child_process` — which Vite externalises for the browser and then
 * fails the build on (`"join" is not exported by "__vite-browser-external"`). Types are free
 * (they vanish at compile time); functions are not. Route every renderer-side value import from
 * the contract package through here.
 */
export {
  bridgeRestartWorthwhile,
  machineIsRecoverable,
  newestRestorePointAt,
  overallStored,
  shortCommit,
} from '../../../../packages/ipc/dist/guards.js';
export type { OverallStored } from '../../../../packages/ipc/dist/guards.js';
