#!/usr/bin/env node
/**
 * Writes one artefact's BUILD STAMP: which commit it was built from, and when.
 *
 * WHY a generated file rather than a constant in source: a hand-maintained "built on" literal is
 * wrong the moment nobody remembers to touch it, and `Date.now()` evaluated at import time answers
 * "when did this process start", which is a different question entirely — a daemon that has been
 * up for three weeks would claim to have been built three weeks after its real build. The only
 * honest answer is captured once, by the thing that actually produced the artefact.
 *
 * Usage (from an npm `prebuild`/`predev` script, cwd = the package directory):
 *
 *   node ../../scripts/build-stamp.mjs build-stamp.json
 *
 * The output is gitignored on purpose: it describes a build, not the source, and committing it
 * would make every build dirty the next one. It is refreshed by `npm run build` and by nothing
 * else — a tree recompiled with a bare `tsc -b` keeps the previous stamp, which is correct (it
 * still describes the last real build) but does lag the code during local development. Every consumer treats a missing or malformed stamp as
 * "this build is unstamped" and carries on — a version number that cannot say when it was built is
 * a cosmetic loss, never a reason to fail a build or refuse to start a daemon.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** What `commit` says when git could not be consulted (a source tarball, no git on PATH, …). */
const UNKNOWN_COMMIT = 'unknown';

function git(args, cwd) {
  try {
    // stderr is swallowed: "not a git repository" is an expected, non-fatal outcome here.
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

/**
 * @param {string} cwd directory inside the repository to ask git about
 * @returns {{ commit: string, builtAt: string, dirty?: true }}
 */
export function computeBuildStamp(cwd = process.cwd()) {
  const commit = git(['rev-parse', 'HEAD'], cwd) ?? UNKNOWN_COMMIT;
  // Deliberately REPOSITORY-wide, not scoped to the package being built: the packages are built
  // against each other's `dist/`, so an edit anywhere in the tree can be inside this artefact.
  // Over-reporting "dirty" is the safe direction — it only ever says "the sha alone does not fully
  // describe this build", which in that situation is true.
  const dirty = commit !== UNKNOWN_COMMIT && (git(['status', '--porcelain'], cwd) ?? '') !== '';
  return { commit, builtAt: new Date().toISOString(), ...(dirty ? { dirty: true } : {}) };
}

/**
 * @param {string} outPath where to write the stamp (relative paths resolve against `cwd`)
 * @param {string} cwd
 */
export function writeBuildStamp(outPath, cwd = process.cwd()) {
  const target = resolve(cwd, outPath);
  const stamp = computeBuildStamp(cwd);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
  return { target, stamp };
}

// `process.argv[1]` is this file only when it was run directly, not when it was imported.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] ?? 'build-stamp.json';
  const { target, stamp } = writeBuildStamp(out);
  const short = stamp.commit === UNKNOWN_COMMIT ? UNKNOWN_COMMIT : stamp.commit.slice(0, 7);
  process.stdout.write(`build stamp ${short}${stamp.dirty === true ? '-dirty' : ''} @ ${stamp.builtAt} → ${target}\n`);
}
