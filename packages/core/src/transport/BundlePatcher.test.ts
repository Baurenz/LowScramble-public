/**
 * Unit tests against synthetic fixtures shaped like the real obfuscated bundle — no live
 * `scramble-cli` install required. The structural regexes were additionally live-verified
 * (2026-07-23) against the real installed 0.0.12 bundle on this machine: each anchor matched exactly
 * once, and the patched output passed `node --check` — that verification lives in this session's
 * notes, not as a machine-dependent test here.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  applyBase64Patch,
  applyDecoderPatch,
  applyUploadCipherPatch,
  decoderIdentifierIsPlausible,
  proveBase64PatchEquivalence,
  proveUploadCipherEquivalence,
  resolveBundleJsPath,
  resolvePatchedLauncher,
  type BundlePatcherDeps,
} from './BundlePatcher.js';

// Shaped exactly to the structural anchors in BundlePatcher.ts — see that file's regex doc comments
// for how each capture group lines up.
const DECODER_SNIPPET =
  "const _0x1=_0x2[0x0],_0x3=_0x4+_0x1,_0x5=_0x6['abc'][_0x3];return!_0x5?(_0x7=_0x6['def'](_0x7),_0x6['abc'][_0x3]=_0x7):_0x7=_0x5,_0x7;}";
// The plausibility gate (decoderIdentifierIsPlausible) requires the matched `dec` identifier (_0x6
// here) to be aliased `const X=_0x6;` at least 5 times elsewhere — the real obfuscator's own
// convention, live-verified (50 aliases in the installed 0.0.12 bundle). Fixtures that want the
// decoder patch to actually apply must include enough of these.
const DECODER_ALIASES = Array.from({ length: 5 }, (_, i) => `function s${String(i)}(){const _0xa${String(i)}=_0x6;}`).join('\n');
const B64_ENCODE_SNIPPET = "'bytesToBase64'](_0xa){const _0xb=_0xc;return btoa(this[_0xb(0x1)](_0xa));}";
const B64_DECODE_SNIPPET = "[_0xd(0x2)](_0xe){return this['stringToBytes'](atob(_0xe));}";
// _0x[0-9a-f]+ means the identifier tail must be hex digits ONLY — g/h/i/j/k are not valid hex, so
// these use 0x11.._0x15 rather than continuing the a..k alphabet from the snippets above.
const UPLOAD_CALL_SNIPPET =
  "_0x11=this['getEncryptionBytes'](_0x12,_0x13['EncryptionValueTypes']['string'],_0x14)";
const UPLOAD_B2S_SNIPPET = "_0x15=this['encryptionService']['bytesToString'](_0x16)";

function fakeBundle(): string {
  return [
    'function decoder(idx){',
    DECODER_SNIPPET,
    // B64_ENCODE_RE's match starts right at the quoted key (no leading `[` captured — the regex's own
    // doc comment on B64_ENCODE_RE shows the bracket is external context), matching a computed-key
    // method shorthand `[key](args){...}`; B64_DECODE_SNIPPET already carries its own `[...]` since
    // its regex captures the whole bracket expression as group 1. A comma separates the two methods.
    `const obj={[${B64_ENCODE_SNIPPET}`,
    `,${B64_DECODE_SNIPPET}`,
    '};',
    `function upload(){${UPLOAD_CALL_SNIPPET};${UPLOAD_B2S_SNIPPET};}`,
    DECODER_ALIASES,
  ].join('\n');
}

describe('applyDecoderPatch', () => {
  it('rewrites the memo-key concat into an integer-indexed array memo', () => {
    const { source, applied } = applyDecoderPatch(fakeBundle());
    assert.equal(applied, true);
    assert.match(source, /_0x6\['__r'\]/);
    // The replacement indexes the new array memo by `idx` alone (group 4), not the old `idx+keyroot`
    // concat key (group 3) — exactly the point of the patch: an integer index, not a string concat.
    assert.match(source, /_0x6\['__a'\]\[_0x4\]/);
    // The original memo-key concat is gone.
    assert.doesNotMatch(source, /_0x3=_0x4\+_0x1,_0x5=_0x6\['abc'\]\[_0x3\]/);
  });

  it('skips (does not throw) when the anchor is absent, with a distinguishable reason', () => {
    const result = applyDecoderPatch('function unrelated(){return 1;}');
    assert.equal(result.applied, false);
    assert.equal(result.source, 'function unrelated(){return 1;}');
    assert.equal(result.applied === false && result.reason, 'no-anchor');
  });

  it('skips when the anchor appears more than once (ambiguous — never guess)', () => {
    const twice = `${DECODER_SNIPPET}\n${DECODER_SNIPPET}`;
    const result = applyDecoderPatch(twice);
    assert.equal(result.applied, false);
    assert.equal(result.applied === false && result.reason, 'no-anchor');
  });

  it('skips a shape-matched but implausible decoder — too few alias references, with a distinguishable reason', () => {
    // The tail matches DECODER_TAIL_RE on its own, but `_0x6` is never aliased elsewhere in the file
    // the way the real pervasively-used string decoder is (50/104 aliases, live-verified on the real
    // 0.0.12/0.0.13 bundles) — a coincidental single-use cache object with this exact shape must NOT
    // be patched. The reason must say "implausible", not "no-anchor" — they want different follow-up.
    const result = applyDecoderPatch(DECODER_SNIPPET);
    assert.equal(result.applied, false);
    assert.equal(result.applied === false && result.reason, 'implausible');
  });

  it('decoderIdentifierIsPlausible requires the alias count, not just any occurrence', () => {
    assert.equal(decoderIdentifierIsPlausible(DECODER_SNIPPET, '_0x6'), false);
    assert.equal(decoderIdentifierIsPlausible(`${DECODER_SNIPPET}\n${DECODER_ALIASES}`, '_0x6'), true);
    // Four aliases (one short of the threshold) still fails.
    const fourAliases = Array.from({ length: 4 }, (_, i) => `const _0xb${String(i)}=_0x6;`).join('\n');
    assert.equal(decoderIdentifierIsPlausible(`${DECODER_SNIPPET}\n${fourAliases}`, '_0x6'), false);
  });
});

describe('applyBase64Patch', () => {
  it('swaps both directions for native Buffer base64', () => {
    const { source, applied } = applyBase64Patch(fakeBundle());
    assert.equal(applied, true);
    assert.match(source, /Buffer\.from\(_0xa\)\.toString\('base64'\)/);
    assert.match(source, /new Uint8Array\(Buffer\.from\(_0xe,'base64'\)\)/);
  });

  it('skips when only one of the two directions is present', () => {
    const { applied } = applyBase64Patch(B64_ENCODE_SNIPPET);
    assert.equal(applied, false);
  });
});

describe('applyUploadCipherPatch', () => {
  it('adds the Uint8Array fast-path and drops the identity bytesToString call', () => {
    const { source, applied } = applyUploadCipherPatch(fakeBundle());
    assert.equal(applied, true);
    assert.match(source, /_0x11=_0x12 instanceof Uint8Array\?_0x12:this\['getEncryptionBytes'\]/);
    assert.match(source, /_0x15=_0x16;/);
  });
});

describe('equivalence proofs', () => {
  it('proveBase64PatchEquivalence does not throw (Buffer base64 matches btoa/atob byte-for-byte)', () => {
    assert.doesNotThrow(() => proveBase64PatchEquivalence());
  });

  it('proveUploadCipherEquivalence does not throw (latin1 round-trip is an identity for all bytes)', () => {
    assert.doesNotThrow(() => proveUploadCipherEquivalence());
  });
});

// The resolver builds paths with node:path `join`, which uses the HOST separator — same convention
// as `scrambleCli.test.ts`. Using `win32`-shaped paths + `;`-joined PATH sidesteps a POSIX host
// splitting `C:\...` on the drive-letter colon, so these run correctly on any host.
describe('resolveBundleJsPath', () => {
  const BIN_DIR = 'C:\\Users\\lowry\\AppData\\Roaming\\npm';
  const CANDIDATE = join(BIN_DIR, 'scramble-cli');
  const REAL_JS = join(BIN_DIR, 'node_modules', '@scramble-cloud', 'cli', 'dist', 'npm', 'scramble-cli.js');
  const deps = { platform: 'win32' as NodeJS.Platform, env: { PATH: `C:\\Windows\\system32;${BIN_DIR}` } };

  it('uses the single .js prefixArg directly (the Windows-JS-entry case) without touching PATH', async () => {
    const path = await resolveBundleJsPath(
      { binary: 'C:\\app\\electron.exe', prefixArgs: [REAL_JS] },
      { ...deps, exists: async () => false, realpath: async () => undefined },
    );
    assert.equal(path, REAL_JS);
  });

  it('searches PATH for a bare binary name and follows the symlink', async () => {
    const path = await resolveBundleJsPath(
      { binary: 'scramble-cli', prefixArgs: [] },
      {
        ...deps,
        exists: async (p) => p === CANDIDATE,
        realpath: async (p) => (p === CANDIDATE ? REAL_JS : undefined),
      },
    );
    assert.equal(path, REAL_JS);
  });

  it('returns undefined when nothing on PATH matches', async () => {
    const path = await resolveBundleJsPath(
      { binary: 'scramble-cli', prefixArgs: [] },
      { ...deps, exists: async () => false, realpath: async () => undefined },
    );
    assert.equal(path, undefined);
  });

  it('refuses a resolved target that is not a .js file (security review — defense in depth)', async () => {
    const NOT_JS = join(BIN_DIR, 'scramble-cli.exe');
    const path = await resolveBundleJsPath(
      { binary: 'scramble-cli', prefixArgs: [] },
      { ...deps, exists: async (p) => p === CANDIDATE, realpath: async (p) => (p === CANDIDATE ? NOT_JS : undefined) },
    );
    assert.equal(path, undefined);
  });
});

describe('resolvePatchedLauncher', () => {
  const BUNDLE_PATH = join('C:\\npm\\node_modules\\@scramble-cloud\\cli\\dist\\npm', 'scramble-cli.js');
  const SIBLING_PATH = join(dirname(BUNDLE_PATH), 'scramble-cli.fast.js');
  const launcher = { binary: 'C:\\app\\electron.exe', prefixArgs: [BUNDLE_PATH] };

  function baseDeps(overrides: Partial<BundlePatcherDeps> = {}): BundlePatcherDeps {
    return {
      platform: 'linux',
      env: {},
      execPath: '/usr/bin/node',
      exists: async () => true,
      realpath: async (p) => p,
      readBundle: async () => fakeBundle(),
      writeBundle: async () => {},
      checkSyntax: async () => ({ ok: true }),
      ...overrides,
    };
  }

  it('applies all three patches and points the launcher at the patched sibling', async () => {
    const written: { path: string; content: string }[] = [];
    const outcome = await resolvePatchedLauncher(
      launcher,
      baseDeps({ writeBundle: async (path, content) => void written.push({ path, content }) }),
    );
    assert.deepEqual(outcome.applied.sort(), ['base64', 'decoder', 'upload-cipher']);
    assert.deepEqual(outcome.launcher, { binary: '/usr/bin/node', prefixArgs: [SIBLING_PATH] });
    assert.equal(written.length, 1);
    assert.equal(written[0]?.path, SIBLING_PATH);
  });

  it('reports an implausible-but-shape-matched decoder distinctly from a no-anchor skip', async () => {
    // Same DECODER_SNIPPET as applyDecoderPatch's own test, but through the full pipeline — the base64
    // and upload anchors are absent entirely here, so only the decoder note is under test.
    const outcome = await resolvePatchedLauncher(launcher, baseDeps({ readBundle: async () => DECODER_SNIPPET }));
    assert.equal(outcome.applied.length, 0);
    assert.match(outcome.notes.join(' '), /not aliased enough elsewhere/);
    assert.doesNotMatch(outcome.notes.join(' '), /decoder patch anchor did not match/);
  });

  it('falls back to the stock launcher, unchanged, when the bundle cannot be found', async () => {
    const stockLauncher = { binary: 'scramble-cli', prefixArgs: [] };
    const outcome = await resolvePatchedLauncher(
      stockLauncher,
      baseDeps({ exists: async () => false, realpath: async () => undefined }),
    );
    assert.deepEqual(outcome.launcher, stockLauncher);
    assert.equal(outcome.applied.length, 0);
    assert.match(outcome.notes.join(' '), /could not locate/);
  });

  it('falls back to the stock launcher, unchanged, when no anchor matches this build', async () => {
    const outcome = await resolvePatchedLauncher(
      launcher,
      baseDeps({ readBundle: async () => 'function totallyDifferentBundleShape(){return 1;}' }),
    );
    assert.deepEqual(outcome.launcher, launcher);
    assert.equal(outcome.applied.length, 0);
  });

  it('falls back to the stock launcher, unchanged, when the patched output fails node --check', async () => {
    const outcome = await resolvePatchedLauncher(
      launcher,
      baseDeps({ checkSyntax: async () => ({ ok: false, detail: 'SyntaxError: Unexpected token' }) }),
    );
    assert.deepEqual(outcome.launcher, launcher);
    assert.equal(outcome.applied.length, 0);
    assert.match(outcome.notes.join(' '), /node --check/);
    assert.match(outcome.notes.join(' '), /Unexpected token/);
  });

  it('treats a node --check timeout the same as any other failed check', async () => {
    const outcome = await resolvePatchedLauncher(
      launcher,
      baseDeps({ checkSyntax: async () => ({ ok: false, detail: 'timed out after 15000ms' }) }),
    );
    assert.deepEqual(outcome.launcher, launcher);
    assert.equal(outcome.applied.length, 0);
  });

  it('falls back to the stock launcher, unchanged, when writing the sibling fails', async () => {
    const outcome = await resolvePatchedLauncher(
      launcher,
      baseDeps({
        writeBundle: async () => {
          throw new Error('disk full');
        },
      }),
    );
    assert.deepEqual(outcome.launcher, launcher);
    assert.equal(outcome.applied.length, 0);
  });

  it('never writes anything and returns the stock launcher when the bundle cannot be read', async () => {
    let wrote = false;
    const outcome = await resolvePatchedLauncher(
      launcher,
      baseDeps({
        readBundle: async () => {
          throw new Error('EACCES');
        },
        writeBundle: async () => {
          wrote = true;
        },
      }),
    );
    assert.deepEqual(outcome.launcher, launcher);
    assert.equal(wrote, false);
  });
});

// Exercises the REAL default implementations (fs read/write/rename, a real `node --check` child
// process) end to end, against a real temp directory — not the injected fakes used above. Note this
// proves the single-writer happy/failure paths for real; it does NOT exercise concurrent writers
// racing on the same sibling path (the scenario `defaultWriteBundle`'s atomic-rename exists to make
// safe) — that safety comes from the OS-level guarantee that `rename()` within one filesystem is
// atomic, not from anything a unit test needs to (or usefully can) reproduce (second review round,
// 2026-07-23).
describe('resolvePatchedLauncher (real filesystem, real node --check)', () => {
  it('writes the patched sibling via a temp-file rename, leaving no stray temp file behind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bundlepatcher-'));
    try {
      const bundlePath = join(dir, 'scramble-cli.js');
      await writeFile(bundlePath, fakeBundle(), 'utf8');

      const outcome = await resolvePatchedLauncher(
        { binary: process.execPath, prefixArgs: [bundlePath] },
        { logger: { info: () => {}, warn: () => {} } },
      );

      assert.deepEqual(outcome.applied.sort(), ['base64', 'decoder', 'upload-cipher']);
      const siblingPath = join(dir, 'scramble-cli.fast.js');
      assert.deepEqual(outcome.launcher, { binary: process.execPath, prefixArgs: [siblingPath] });

      const written = await readFile(siblingPath, 'utf8');
      assert.match(written, /_0x6\['__a'\]/); // the decoder patch actually landed on disk

      // No leftover `.scramble-cli.fast.js.<hex>.tmp` — the rename cleaned it up.
      const entries = await readdir(dir);
      assert.deepEqual(
        entries.filter((e) => e.includes('.tmp')),
        [],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to stock when the real node --check genuinely fails to parse', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bundlepatcher-'));
    try {
      // Shaped to match every anchor, but with the decoder replacement landing inside code that is
      // otherwise deliberately unbalanced (an extra `{`), so the real `node --check` fails for real.
      const broken = `${fakeBundle()}\n{`;
      const bundlePath = join(dir, 'scramble-cli.js');
      await writeFile(bundlePath, broken, 'utf8');
      const stockLauncher = { binary: process.execPath, prefixArgs: [bundlePath] };

      const outcome = await resolvePatchedLauncher(stockLauncher, {
        logger: { info: () => {}, warn: () => {} },
      });

      assert.deepEqual(outcome.launcher, stockLauncher);
      assert.equal(outcome.applied.length, 0);
      assert.match(outcome.notes.join(' '), /node --check/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
