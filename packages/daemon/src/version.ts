/**
 * WHO THIS BUILD IS — read off the artefact at runtime, never typed into this file.
 *
 * This module used to be one line: `export const DAEMON_VERSION = '0.0.0'` with a comment saying
 * it was "kept in sync with package.json by hand". It was not, and could not be: the desktop app
 * shipped 0.3.0 while every `status` response, every `--version`, and the version the GUI sidebar
 * renders all said 0.0.0. A literal here has no mechanism to be right — so there is no literal.
 *
 * Both facts come from files the build produced, next to the code that is running:
 *  - `package.json` — the single version every workspace now shares (one release, one number).
 *  - `build-stamp.json` — commit sha + build time, written by `scripts/build-stamp.mjs` in the
 *    daemon's `prebuild`. Gitignored: it describes a build, not the source.
 *
 * Read once, at module load, and deliberately NOT cached lazily: these are two small reads of
 * files that ship inside the artefact, and a daemon that cannot say who it is should find that out
 * at start rather than the first time a client asks. Neither read may throw — a daemon whose whole
 * job is keeping the user's files in sync must not fail to boot over a cosmetic label.
 *
 * `createRequire(import.meta.url)` resolves against THIS module's location — `dist/version.js` —
 * so `../package.json` is the daemon package's own, both in the monorepo and inside a packaged
 * app's `app.asar/node_modules/@lowscramble/daemon/`. Same mechanism `packages/cli` already uses
 * for `lowscramble --version`.
 */

import { createRequire } from 'node:module';
import { parseBuildStamp, type BuildStamp } from '@lowscramble/ipc';

/**
 * What `DAEMON_VERSION` says when `package.json` could not be read at all.
 *
 * A valid semver so nothing downstream chokes on it, a prerelease so it sorts BELOW every real
 * release, and visibly not a version anybody chose — the point is that a broken install announces
 * itself instead of impersonating one.
 */
const UNKNOWN_VERSION = '0.0.0-unknown';

function readPackageVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg: unknown = require('../package.json');
    if (typeof pkg !== 'object' || pkg === null) return UNKNOWN_VERSION;
    const { version } = pkg as Record<string, unknown>;
    return typeof version === 'string' && version !== '' ? version : UNKNOWN_VERSION;
  } catch {
    return UNKNOWN_VERSION;
  }
}

function readBuildStamp(): BuildStamp | undefined {
  try {
    const require = createRequire(import.meta.url);
    // Absent on any build that skipped `prebuild` (a fresh checkout typechecked with `tsc -b`) —
    // expected, and the reason every consumer treats "no stamp" as a normal state. ⚠ The other
    // side of that: a tree recompiled with a bare `tsc -b` keeps the stamp of its last real
    // `npm run build`, so during local development the build time can lag the code. It is a fact
    // about the last BUILD, which is exactly what it claims to be.
    return parseBuildStamp(require('../build-stamp.json'));
  } catch {
    return undefined;
  }
}

/** Version reported by `status` and `--version`. The daemon package's real `package.json` version. */
export const DAEMON_VERSION: string = readPackageVersion();

/**
 * Which build {@link DAEMON_VERSION} is — sha + build time — or `undefined` on an unstamped build.
 * Goes on the wire in `DaemonStatus.build`, which is what makes a version number in the GUI
 * hoverable: two daemons can both be 0.3.0 and be days apart.
 */
export const DAEMON_BUILD: BuildStamp | undefined = readBuildStamp();
