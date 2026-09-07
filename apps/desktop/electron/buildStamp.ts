/**
 * The desktop app's OWN build stamp — commit sha + build time, read off the artefact at runtime.
 *
 * Deliberately separate from the daemon's (`DaemonStatus.build`), and never derived from it. They
 * are two artefacts: the daemon may be a systemd unit on another tailnet machine, built days apart
 * from the GUI driving it, and after this change they also share a version *number* — so "which
 * build" is the only question left that distinguishes them. Presenting one artefact's stamp under
 * the other's version would be worse than showing none.
 *
 * `app.getVersion()` already reads `package.json` at runtime, so the version itself needs nothing
 * here. Only the stamp does, and it comes from `build-stamp.json` written by this package's
 * `predev`/`prebuild` (`scripts/build-stamp.mjs`).
 *
 * ONE relative path covers both layouts, because they have the same shape:
 *   dev  : `apps/desktop/out/main/index.js`  → `../../build-stamp.json`
 *   prod : `app.asar/out/main/index.js`      → `app.asar/build-stamp.json`
 * (the same trick `paths.ts` uses for `build/`). The packaged copy exists only because
 * `build-stamp.json` is listed in electron-builder.yml's `files` — keep the two together.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseBuildStamp, type BuildStamp } from '@lowscramble/ipc';

/**
 * `undefined` = not looked up yet; `null` = looked up and there is none. Cached because `app.info`
 * is answered on every renderer mount and the answer cannot change while the process lives.
 */
let cached: BuildStamp | null | undefined;

export function appBuildStamp(): BuildStamp | undefined {
  if (cached === undefined) {
    cached = read() ?? null;
  }
  return cached ?? undefined;
}

function read(): BuildStamp | undefined {
  try {
    const path = join(import.meta.dirname, '..', '..', 'build-stamp.json');
    return parseBuildStamp(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  } catch {
    // Missing (a build that skipped the generator) or malformed (a truncated write). Either way the
    // app is simply unstamped — never a reason to fail the window that was about to open.
    return undefined;
  }
}
