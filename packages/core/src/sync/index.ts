/**
 * Sync engine — the heart of the product.
 *
 * ```
 * Scheduler ──when──► SyncEngine ──spawn──► rclone (bisync | sync)
 *                          │                    │
 *                          │                stderr NDJSON
 *                          │                    ▼
 *                          │              logParse.ts ──► progress / conflicts / aborts
 *                          ▼
 *                    ConflictStore  (conflicts.json; the only place a winner is ever picked)
 * ```
 *
 * `mode: 'sync'` → `rclone bisync` with ADR-0005's full safety set; `mode: 'backup'` → one-way
 * `rclone sync --backup-dir <vault>:_trash/<date>/…`, so a local delete never hard-deletes the
 * cloud copy. Exact argv for both is built by (and only by) `args.ts`.
 *
 * **Both modes run the rclone CLI, not the rc API** — `args.ts`'s module docs record the live
 * measurements behind that decision (in short: `sync/bisync` over rc has no reachable
 * `--max-delete`, pinning it at 0 % so no deletion could ever propagate, and drops the run log
 * entirely on failure).
 *
 * The wire DTOs live in `@lowscramble/ipc`; the daemon maps these internal shapes to them. `core`
 * never imports `ipc`.
 */

export * from './types.js';
export * from './args.js';
export * from './folderSize.js';
export * from './logParse.js';
export * from './runner.js';
export * from './ConflictStore.js';
export * from './SyncEngine.js';
export * from './Scheduler.js';
export * from './UploadLedger.js';
export * from './QuotaHoldStore.js';
