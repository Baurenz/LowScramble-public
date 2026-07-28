import { app } from 'electron';
import { join } from 'node:path';

/**
 * Where the bundled, non-code assets live at runtime.
 *
 * dev  : `apps/desktop/out/main/index.js` → `../../build/...`
 * prod : copied by electron-builder into `process.resourcesPath` via `extraResources`.
 */
export function assetPath(...segments: string[]): string {
  const base = app.isPackaged
    ? join(process.resourcesPath, 'assets')
    : join(import.meta.dirname, '..', '..', 'build');
  return join(base, ...segments);
}

/** The renderer's production entry point (`file://`). */
export function rendererIndexHtml(): string {
  return join(import.meta.dirname, '..', 'renderer', 'index.html');
}

/** Per-user, per-app writable directory: `~/.config/LowScramble` on Linux. */
export function userDataPath(...segments: string[]): string {
  return join(app.getPath('userData'), ...segments);
}
