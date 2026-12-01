// Runs the renderer's pure-logic tests (src/**/*.test.ts) under node:test.
//
// The renderer is bundled by Vite and imports through the `@/` alias, so Node cannot run these files
// directly. esbuild (already in the tree via Vite) bundles each test with that alias resolved, with
// `window` stubbed because `src/lib/api.ts` reads `window.lowscramble` at import time — none of the
// tested modules call it. Bundles go to a temp dir, never into the tree.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src');
// Pure main-process logic (no `electron` import) is tested here too: it is the same node:test,
// and the decisions in it — "may an unattended update restart the app now?" — are exactly the ones
// worth a test. An ALLOWLIST, not a glob: the other electron/*.test.ts files import `electron` (or
// modules that do), cannot be bundled for Node, and are deliberately not run here.
const PURE_ELECTRON_TESTS = ['updateGate.test.ts', 'updateRelaunch.test.ts', 'updateFeed.test.ts'].map((f) =>
  join(root, 'electron', f),
);

async function findTests(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await findTests(full)));
    else if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

const tests = [...(await findTests(src)), ...PURE_ELECTRON_TESTS];
if (tests.length === 0) {
  console.log('no renderer tests');
  process.exit(0);
}

const outdir = await mkdtemp(join(tmpdir(), 'lowscramble-renderer-tests-'));
const result = await build({
  entryPoints: tests,
  outdir,
  outbase: root,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
  alias: { '@': src },
  // Bundled CJS deps (zustand pulls React) expect `require`; give the ESM bundle one.
  banner: {
    js: [
      "import { createRequire as __cr } from 'node:module';",
      'const require = __cr(import.meta.url);',
      'globalThis.window ??= { lowscramble: {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };',
      'globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };',
    ].join('\n'),
  },
  metafile: true,
});

const files = Object.keys(result.metafile.outputs).filter((f) => f.endsWith('.js'));
const run = spawnSync(process.execPath, ['--test', ...files.map((f) => resolve(f))], { stdio: 'inherit' });
process.exit(run.status ?? 1);
