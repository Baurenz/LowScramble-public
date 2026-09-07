/**
 * A managed, in-place performance patch for the user's own installed `scramble-cli` bundle.
 *
 * ## What this is, precisely
 *
 * The vendor ships `scramble-cli` through a string-array obfuscator. Profiling a real upload showed
 * the obfuscation *decoder* — not encryption — is 46% of the bridge's CPU (PERFORMANCE.md, measured
 * 2026-07-22/23). Three structural patches to the installed bundle, each proven byte-identical to the
 * original behaviour, recover most of that: a decoder memoization (~2x), a base64/latin1 marshalling
 * swap to native `Buffer` (download 13→41 MB/s single-file), and an upload cipher-input round-trip
 * skip (~1.3-3x upload, more on weaker CPUs). All three are **already live and proven** on the
 * reference machine (PERFORMANCE.md's "Levers ledger": decoder/base64/upload-cipher all "LIVE,
 * proven") — this module is what makes LowScramble apply them automatically instead of requiring a
 * hand-run PowerShell script (`~/.scramble-cli/patch-bundle.ps1`, the reference implementation this
 * was ported from and cross-checked against).
 *
 * ## Safety model — read before touching the regexes below
 *
 * 1. **Structural, not literal, anchors.** The obfuscator reseeds every identifier on each vendor
 *    build, so a literal-text or whole-file-digest match would only ever match one exact build. Every
 *    pattern here matches the code's *shape*, capturing identifiers as groups, and is verified
 *    (2026-07-23) to match both the 0.0.12 (this machine) and 0.0.13 (homeserver) installed bundles.
 * 2. **Fail closed, always.** A pattern must match **exactly once**. Zero matches (patch not
 *    applicable) or more than one (an anchor became ambiguous — treat as "shape changed, don't
 *    trust it") both skip that patch rather than guess. The decoder/base64/upload patches are
 *    independent — one skipping never blocks the others.
 * 3. **`node --check` gates the final output.** If the patched file fails to parse, this returns the
 *    original stock launcher untouched. The bridge must never be handed something broken.
 * 4. **Two different kinds of "proven" — do not conflate them.** The base64 and upload-cipher
 *    transforms are mathematical identities (a latin1 byte<->string round-trip, and native `Buffer`
 *    base64 vs `btoa`/`atob`) that hold for *any* correctly-shaped match, independent of which exact
 *    bundle build matched — {@link proveBase64PatchEquivalence} and
 *    {@link proveUploadCipherEquivalence} prove that abstractly, offline, in milliseconds, every time
 *    this module runs (mirroring the reference script's original 239/1398/60-case offline proofs).
 *    That is NOT the same claim as "this exact running bridge, patched, behaves identically" — that
 *    stronger claim needs a live round-trip against a real bridge, which **has** separately been done
 *    by hand on the reference machine (PERFORMANCE.md, byte-exact 1 MB + 128 MB round-trips) but is
 *    not something this module re-proves on every daemon start. If a live round-trip against a real
 *    account is ever wanted as an additional automated gate, that is future work, not this module.
 * 5. **Never committed.** This only ever reads the user's own installed bundle and writes a sibling
 *    `<name>.fast.js` next to it, outside this repo. `.gitignore` excludes `scramble-cli*.js`.
 *
 * ## Where the bundle lives
 *
 * On Windows, `packages/daemon/src/scrambleCli.ts`'s `resolveScrambleCliLauncher` already finds the
 * `.js` entry behind the npm `.cmd` shim (returned in `prefixArgs`) — this module just uses that path
 * directly when present. On POSIX (and as a fallback anywhere), the npm-global `scramble-cli` command
 * is typically a symlink into `lib/node_modules/@scramble-cloud/cli/dist/npm/scramble-cli.js`, which
 * this module resolves itself by searching `PATH` and following the symlink.
 */

import { createHash, randomBytes } from 'node:crypto';
import { access, readFile, realpath as fsRealpath, rename, unlink, writeFile } from 'node:fs/promises';
import { execFile, type ExecFileException } from 'node:child_process';
import { basename, dirname, isAbsolute, join } from 'node:path';

/** Structural shape of `resolveScrambleCliLauncher`'s return value — duplicated deliberately so this
 * module (in `core`) never depends on the daemon package. See `BridgeStatus`/`BridgeInfo` for the same
 * pattern elsewhere in this codebase. */
export interface CliLauncherLike {
  binary: string;
  prefixArgs: readonly string[];
}

export type AppliedPatch = 'decoder' | 'base64' | 'upload-cipher';

export interface BundlePatchOutcome {
  /** The launcher to actually spawn — the patched sibling when any patch applied, else `launcher` unchanged. */
  launcher: CliLauncherLike;
  applied: AppliedPatch[];
  /** Human-readable, never thrown — for daemon startup logging only. */
  notes: string[];
}

export interface BundlePatcherDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The Node/Electron binary to run the patched `.js` sibling with. */
  execPath?: string;
  exists?: (path: string) => Promise<boolean>;
  realpath?: (path: string) => Promise<string | undefined>;
  readBundle?: (path: string) => Promise<string>;
  writeBundle?: (path: string, content: string) => Promise<void>;
  /** Runs `node --check <path>`. Bounded by a timeout so a wedged child can never hang the caller —
   * see {@link CHECK_SYNTAX_TIMEOUT_MS}. Injectable for tests. */
  checkSyntax?: (path: string) => Promise<{ ok: boolean; detail?: string }>;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
}

const nullLogger = { info: (): void => {}, warn: (): void => {} };

// ── decoder memoization (always applied when the anchor matches) ───────────────────────────────────

/**
 * The obfuscation decoder's cache-tail, matched by shape. Its memo key is a `number + string` concat
 * (`idx + stringArrayRoot`), which allocates a fresh string and does a dict-mode lookup on *every*
 * string access — including inside the per-chunk transfer loops (46% of a real upload's CPU,
 * measured). The replacement swaps that for an integer-indexed array memo, invalidated only if the
 * string-array root itself changes (it is rotated once at startup, so this is semantically identical).
 *
 * Groups: 1 keyroot (`=arr[0x0]`), 2 arr, 3 key (`=idx+keyroot`), 4 idx, 5 cached, 6 dec (the decoder
 * function object), 7 cacheprop, 8 val, 9 decprop. Verified 2026-07-23 to match exactly once against
 * both the installed 0.0.12 and 0.0.13 bundles.
 *
 * **Anchor-strength caveat (security review, 2026-07-23):** unlike the base64/upload patches below,
 * every identifier here is a free-form capture — "check a cache, else compute and store" is a common
 * enough shape that `matches.length === 1` alone only proves *this shape* is unique in the file, not
 * that the match is semantically the string-array decoder. {@link decoderIdentifierIsPlausible} adds a
 * second, independent check: a real per-string decoder is aliased via `const X=dec;` at the top of
 * dozens of unrelated function scopes throughout the bundle (an obfuscator convention verified live
 * against BOTH real installs — 50 such aliases on the installed 0.0.12 bundle, 104 on the installed
 * 0.0.13 bundle on a reference Linux install, second review round 2026-07-23); an unrelated single-shot cache object
 * essentially never is. Both checks must pass.
 */
const DECODER_TAIL_RE =
  /const (_0x[0-9a-f]+)=(_0x[0-9a-f]+)\[0x0\],(_0x[0-9a-f]+)=(_0x[0-9a-f]+)\+\1,(_0x[0-9a-f]+)=(_0x[0-9a-f]+)\['(\w+)'\]\[\3\];return!\5\?\((_0x[0-9a-f]+)=\6\['(\w+)'\]\(\8\),\6\['\7'\]\[\3\]=\8\):\8=\5,\8;\}/;

/** Minimum `const X=dec;`-style aliases required elsewhere in the file — see the doc above. */
const MIN_DECODER_ALIAS_COUNT = 5;

/**
 * True when `identifier` is aliased (`const X=identifier;` / `,`) at least
 * {@link MIN_DECODER_ALIAS_COUNT} times in `source` — the second, independent signal that a
 * `DECODER_TAIL_RE` match is really the pervasively-used string decoder, not a coincidentally
 * shaped, unrelated single-use cache.
 */
export function decoderIdentifierIsPlausible(source: string, identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const aliasRe = new RegExp(`const _0x[0-9a-f]+=${escaped}[,;]`, 'g');
  return [...source.matchAll(aliasRe)].length >= MIN_DECODER_ALIAS_COUNT;
}

/** Why {@link applyDecoderPatch} didn't apply — kept distinguishable (second review round, 2026-07-23)
 * so a "the anchor shape changed" log line is never emitted for what was actually a plausibility-check
 * rejection, or vice versa; the two causes want very different follow-up. */
export type DecoderSkipReason = 'no-anchor' | 'implausible';

export function applyDecoderPatch(
  source: string,
): { source: string; applied: true } | { source: string; applied: false; reason?: DecoderSkipReason } {
  const matches = [...source.matchAll(new RegExp(DECODER_TAIL_RE, 'g'))];
  if (matches.length !== 1) return { source, applied: false, reason: 'no-anchor' };
  const m = matches[0];
  if (m === undefined) return { source, applied: false, reason: 'no-anchor' };
  const keyroot = m[1];
  const arr = m[2];
  const idx = m[4];
  const cached = m[5];
  const dec = m[6];
  const cacheprop = m[7];
  const val = m[8];
  const decprop = m[9];
  if (
    keyroot === undefined || arr === undefined || idx === undefined || cached === undefined ||
    dec === undefined || cacheprop === undefined || val === undefined || decprop === undefined ||
    m.index === undefined
  ) {
    return { source, applied: false, reason: 'no-anchor' };
  }
  if (!decoderIdentifierIsPlausible(source, dec)) return { source, applied: false, reason: 'implausible' };
  const replacement =
    `const ${keyroot}=${arr}[0x0];` +
    `if(${dec}['__r']!==${keyroot}){${dec}['__r']=${keyroot};${dec}['__a']=[];}` +
    `const ${cached}=${dec}['__a'][${idx}];` +
    `if(${cached}!==undefined)return ${cached};` +
    `${val}=${dec}['${decprop}'](${val});` +
    `${dec}['__a'][${idx}]=${val};` +
    `return ${val};}`;
  const patched = source.slice(0, m.index) + replacement + source.slice(m.index + m[0].length);
  return { source: patched, applied: true };
}

// ── base64/latin1 marshalling → native Buffer ───────────────────────────────────────────────────────

/**
 * Both directions of the base64/latin1 marshalling around AES-GCM, matched by shape. Both helpers are
 * called single-arg (`wide=false`), which makes them exactly latin1<->base64 — identical to `Buffer`'s
 * own base64 semantics. See {@link proveBase64PatchEquivalence}.
 */
const B64_ENCODE_RE =
  /'bytesToBase64'\]\((_0x[0-9a-f]+)\)\{const (_0x[0-9a-f]+)=(_0x[0-9a-f]+);return btoa\(this\[\2\(0x[0-9a-f]+\)\]\(\1\)\);\}/;
const B64_DECODE_RE =
  /(\[_0x[0-9a-f]+\(0x[0-9a-f]+\)\])\((_0x[0-9a-f]+)\)\{return this\['stringToBytes'\]\(atob\(\2\)\);\}/;

export function applyBase64Patch(source: string): { source: string; applied: boolean } {
  const enc = [...source.matchAll(new RegExp(B64_ENCODE_RE, 'g'))];
  const dec = [...source.matchAll(new RegExp(B64_DECODE_RE, 'g'))];
  if (enc.length !== 1 || dec.length !== 1) return { source, applied: false };
  const p1 = enc[0]?.[1];
  const dkey = dec[0]?.[1];
  const p2 = dec[0]?.[2];
  if (p1 === undefined || dkey === undefined || p2 === undefined) return { source, applied: false };
  let patched = source.replace(
    B64_ENCODE_RE,
    `'bytesToBase64'](${p1}){return Buffer.from(${p1}).toString('base64');}`,
  );
  patched = patched.replace(B64_DECODE_RE, `${dkey}(${p2}){return new Uint8Array(Buffer.from(${p2},'base64'));}`);
  return { source: patched, applied: true };
}

// ── upload cipher-input: skip the identity bytes->string->bytes round-trip ─────────────────────────

/**
 * The upload path's provably-identity round-trip before AES: `bytesToString(chunk)` at the call site
 * turns the chunk into a latin1 string, then `encrypt()` -> `getEncryptionBytes('string')` ->
 * `stringToBytes()` turns it right back into the same bytes. The patch feeds chunk bytes straight into
 * AES-GCM instead. The `instanceof Uint8Array` guard is backward-compatible: every other caller of
 * `getEncryptionBytes` passes a string, so `instanceof` is false and their path is unchanged. See
 * {@link proveUploadCipherEquivalence}.
 */
const UPLOAD_CALL_RE =
  /(_0x[0-9a-f]+)=this\['getEncryptionBytes'\]\((_0x[0-9a-f]+),(_0x[0-9a-f]+)\['EncryptionValueTypes'\]\['string'\],(_0x[0-9a-f]+)\)/;
const UPLOAD_BYTESTOSTRING_RE = /(_0x[0-9a-f]+)=this\['encryptionService'\]\['bytesToString'\]\((_0x[0-9a-f]+)\)/;

export function applyUploadCipherPatch(source: string): { source: string; applied: boolean } {
  const call = [...source.matchAll(new RegExp(UPLOAD_CALL_RE, 'g'))];
  const b2s = [...source.matchAll(new RegExp(UPLOAD_BYTESTOSTRING_RE, 'g'))];
  if (call.length !== 1 || b2s.length !== 1) return { source, applied: false };
  const ur = call[0]?.[1];
  const uv = call[0]?.[2];
  const ue = call[0]?.[3];
  const uw = call[0]?.[4];
  const us = b2s[0]?.[1];
  const ub = b2s[0]?.[2];
  if (ur === undefined || uv === undefined || ue === undefined || uw === undefined || us === undefined || ub === undefined) {
    return { source, applied: false };
  }
  let patched = source.replace(
    UPLOAD_CALL_RE,
    `${ur}=${uv} instanceof Uint8Array?${uv}:this['getEncryptionBytes'](${uv},${ue}['EncryptionValueTypes']['string'],${uw})`,
  );
  patched = patched.replace(UPLOAD_BYTESTOSTRING_RE, `${us}=${ub}`);
  return { source: patched, applied: true };
}

// ── offline equivalence proofs — pure math, no bundle execution, mirrors the reference script's
//    239/1398/60-case offline tests. Run every time this module patches, in milliseconds. ─────────

function bytesToStringLatin1(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

function stringToBytesLatin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function buffersEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function equivalenceCases(): Uint8Array[] {
  const cases: Uint8Array[] = [
    new Uint8Array(0),
    new Uint8Array([0]),
    new Uint8Array([255]),
    new Uint8Array(256).fill(0),
    new Uint8Array(256).fill(255),
    Uint8Array.from({ length: 256 }, (_, i) => i),
  ];
  for (let size = 0; size <= 16; size++) cases.push(new Uint8Array(randomBytes(size)));
  // Sizes crossing every base64 padding boundary (mod 3 = 0, 1, 2), plus a few larger ones.
  for (const size of [3, 4, 5, 6, 7, 8, 300, 1024, 65536]) cases.push(new Uint8Array(randomBytes(size)));
  return cases;
}

/**
 * Proves `Buffer.from(bytes).toString('base64')` / `new Uint8Array(Buffer.from(b64,'base64'))` are
 * byte-identical to the original `btoa(bytesToString(bytes))` / `stringToBytes(atob(b64))` — for
 * every case, both directions, including the round-trip. Throws with a specific message on the first
 * divergence (should be unreachable; this is defence-in-depth, not a stress test).
 */
export function proveBase64PatchEquivalence(): void {
  for (const bytes of equivalenceCases()) {
    const original = btoa(bytesToStringLatin1(bytes));
    const patched = Buffer.from(bytes).toString('base64');
    if (original !== patched) {
      throw new Error(`base64 encode diverged at length ${String(bytes.length)}`);
    }
    const originalBack = stringToBytesLatin1(atob(original));
    const patchedBack = new Uint8Array(Buffer.from(patched, 'base64'));
    if (!buffersEqual(originalBack, bytes) || !buffersEqual(patchedBack, bytes) || !buffersEqual(originalBack, patchedBack)) {
      throw new Error(`base64 round-trip diverged at length ${String(bytes.length)}`);
    }
  }
}

/**
 * Proves `stringToBytesLatin1(bytesToStringLatin1(bytes)) === bytes` for every case — the identity
 * the upload patch relies on to skip the round-trip entirely rather than merely speed it up.
 */
export function proveUploadCipherEquivalence(): void {
  for (const bytes of equivalenceCases()) {
    const roundTripped = stringToBytesLatin1(bytesToStringLatin1(bytes));
    if (!buffersEqual(roundTripped, bytes)) {
      throw new Error(`upload cipher-input round-trip diverged at length ${String(bytes.length)}`);
    }
  }
}

// ── locating the installed bundle ───────────────────────────────────────────────────────────────────

async function defaultExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function defaultRealpath(path: string): Promise<string | undefined> {
  try {
    return await fsRealpath(path);
  } catch {
    return undefined;
  }
}

/**
 * Write `content` to `path` atomically: a randomly-suffixed temp file in the same directory, then
 * `rename()` over the target. **Security review, 2026-07-23**: this machine already runs multiple
 * concurrent `scramble-cli` consumers against one shared install (a GUI-owned isolated daemon, a
 * headless systemd daemon, a manually-run mount — see ADR-0011), and every one of them independently
 * regenerates the *same* sibling path on its own startup. A plain `writeFile` has a window where the
 * file is truncated-but-not-yet-rewritten; two writers racing through that window (or a bridge
 * crash-loop respawning mid-write) could hand a torn, unparseable file to a live bridge process.
 * `rename()` within one filesystem is atomic, so any reader/spawner always sees either the whole old
 * file or the whole new one — the same pattern `packages/core/src/settings/atomicWrite.ts` uses for
 * config files, reimplemented locally here since this artifact has different needs (no durability
 * fsync — it is a derived, regenerated-every-boot cache, not user config).
 */
async function defaultWriteBundle(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Find the real `.js` bundle file behind `launcher`. When `resolveScrambleCliLauncher` already found
 * the Windows `.cmd` shim's JS entry, `prefixArgs` already names it directly. Otherwise (POSIX, or any
 * platform's bare-name fallback) this searches `PATH` for `launcher.binary` and follows symlinks —
 * npm's POSIX global bin is typically a symlink straight into the package's bundled `.js` file.
 */
export async function resolveBundleJsPath(
  launcher: CliLauncherLike,
  deps: Pick<Required<BundlePatcherDeps>, 'platform' | 'env' | 'exists' | 'realpath'>,
): Promise<string | undefined> {
  const prefixJs = launcher.prefixArgs.length === 1 ? launcher.prefixArgs[0] : undefined;
  if (prefixJs !== undefined && prefixJs.toLowerCase().endsWith('.js')) return prefixJs;

  const name = launcher.binary;
  if (name.length === 0) return undefined;

  let candidate: string | undefined;
  if (isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    candidate = (await deps.exists(name)) ? name : undefined;
  } else {
    const rawPath = deps.env['PATH'] ?? deps.env['Path'] ?? deps.env['path'] ?? '';
    const sep = deps.platform === 'win32' ? ';' : ':';
    for (const dir of rawPath.split(sep)) {
      const d = dir.trim();
      if (d.length === 0) continue;
      const joined = join(d, name);
      if (await deps.exists(joined)) {
        candidate = joined;
        break;
      }
    }
  }
  if (candidate === undefined) return undefined;
  const real = (await deps.realpath(candidate)) ?? candidate;
  // Defense in depth: nothing upstream guarantees a PATH/symlink match is actually JS source — the
  // regex anchors would simply fail to match non-JS content anyway, but checking the extension up
  // front means that failure is an explicit, logged "not a .js file" rather than an incidental one.
  return real.toLowerCase().endsWith('.js') ? real : undefined;
}

// ── orchestration ───────────────────────────────────────────────────────────────────────────────────

/** Bounds `node --check`: security review, 2026-07-23 — an unbounded `execFile` here would let a
 * wedged child (a stalled filesystem, an AV/EDR interceptor) hang `resolvePatchedLauncher` forever,
 * which `Daemon.start()` awaits *before* the control server exists — nothing else in the startup
 * path could then report or recover from it. `timeout` guarantees Node kills the child and still
 * invokes the callback. */
const CHECK_SYNTAX_TIMEOUT_MS = 15_000;

function defaultCheckSyntax(execPath: string): (path: string) => Promise<{ ok: boolean; detail?: string }> {
  return (path) =>
    new Promise((resolve) => {
      execFile(
        execPath,
        ['--check', path],
        { timeout: CHECK_SYNTAX_TIMEOUT_MS },
        (err, _stdout, stderr) => {
          if (err === null) {
            resolve({ ok: true });
            return;
          }
          // `killed === true` is Node's own signal that IT terminated the child (via the `timeout`
          // option above, or a maxBuffer overflow) — unlike a bare `err.signal`, which is also set if
          // something else entirely sent the child a signal (e.g. the daemon's own shutdown reaping
          // this process group while a check is in flight). Only the former is genuinely "timed out";
          // conflating the two mislabels an unrelated kill as a timeout (second review round, 2026-07-23).
          const killedByUs = (err as ExecFileException).killed === true;
          const detail = killedByUs
            ? `killed after ${String(CHECK_SYNTAX_TIMEOUT_MS)}ms (timeout or output limit)`
            : (stderr.trim() || err.message);
          resolve({ ok: false, detail });
        },
      );
    });
}

/**
 * Resolve the launcher LowScramble should actually spawn: the patched sibling when any structural
 * anchor matched and the result parses, otherwise `launcher` completely unchanged. Never throws — any
 * failure along the way (bundle not found, unreadable, anchors didn't match, patched output failed to
 * parse) falls back to the stock launcher, because a working unpatched bridge is always better than a
 * broken patched one.
 */
export async function resolvePatchedLauncher(
  launcher: CliLauncherLike,
  rawDeps: BundlePatcherDeps = {},
): Promise<BundlePatchOutcome> {
  const deps = {
    platform: rawDeps.platform ?? process.platform,
    env: rawDeps.env ?? process.env,
    execPath: rawDeps.execPath ?? process.execPath,
    exists: rawDeps.exists ?? defaultExists,
    realpath: rawDeps.realpath ?? defaultRealpath,
    readBundle: rawDeps.readBundle ?? ((p: string) => readFile(p, 'utf8')),
    writeBundle: rawDeps.writeBundle ?? defaultWriteBundle,
    checkSyntax: rawDeps.checkSyntax ?? defaultCheckSyntax(rawDeps.execPath ?? process.execPath),
    logger: rawDeps.logger ?? nullLogger,
  };

  const notes: string[] = [];
  const bundlePath = await resolveBundleJsPath(launcher, deps);
  if (bundlePath === undefined) {
    notes.push('could not locate the installed scramble-cli bundle; running unpatched');
    return { launcher, applied: [], notes };
  }

  let stock: string;
  try {
    stock = await deps.readBundle(bundlePath);
  } catch (err) {
    notes.push(`could not read ${bundlePath}: ${err instanceof Error ? err.message : String(err)}; running unpatched`);
    return { launcher, applied: [], notes };
  }

  const applied: AppliedPatch[] = [];
  let source = stock;

  // Wrapped like its two siblings below even though nothing inside is known to throw today — keeps
  // "never throws" a structural property of this function rather than an incidental one (second
  // review round, 2026-07-23).
  try {
    const decoderResult = applyDecoderPatch(source);
    if (decoderResult.applied) {
      source = decoderResult.source;
      applied.push('decoder');
    } else if (decoderResult.reason === 'implausible') {
      notes.push(
        'decoder patch anchor matched, but the identifier is not aliased enough elsewhere to trust it as the real decoder; skipped',
      );
    } else {
      notes.push('decoder patch anchor did not match this bundle build; skipped');
    }
  } catch (err) {
    notes.push(`decoder patch failed unexpectedly (${err instanceof Error ? err.message : String(err)}); skipped`);
  }

  try {
    proveBase64PatchEquivalence();
    const base64Result = applyBase64Patch(source);
    if (base64Result.applied) {
      source = base64Result.source;
      applied.push('base64');
    } else {
      notes.push('base64 patch anchor did not match this bundle build; skipped');
    }
  } catch (err) {
    notes.push(`base64 patch equivalence proof failed (${err instanceof Error ? err.message : String(err)}); skipped`);
  }

  try {
    proveUploadCipherEquivalence();
    const uploadResult = applyUploadCipherPatch(source);
    if (uploadResult.applied) {
      source = uploadResult.source;
      applied.push('upload-cipher');
    } else {
      notes.push('upload-cipher patch anchor did not match this bundle build; skipped');
    }
  } catch (err) {
    notes.push(`upload-cipher patch equivalence proof failed (${err instanceof Error ? err.message : String(err)}); skipped`);
  }

  if (applied.length === 0) {
    deps.logger.warn('no scramble-cli bundle patch applied; running the stock bundle', { bundlePath, notes });
    return { launcher, applied, notes };
  }

  const siblingPath = join(dirname(bundlePath), `${basename(bundlePath, '.js')}.fast.js`);
  try {
    await deps.writeBundle(siblingPath, source);
  } catch (err) {
    notes.push(`could not write the patched bundle: ${err instanceof Error ? err.message : String(err)}; running unpatched`);
    deps.logger.warn('scramble-cli bundle patch write failed; running the stock bundle', { bundlePath, notes });
    return { launcher, applied: [], notes };
  }

  const check = await deps.checkSyntax(siblingPath);
  if (!check.ok) {
    notes.push(`the patched bundle failed to parse (node --check${check.detail !== undefined ? `: ${check.detail}` : ''}); running unpatched`);
    deps.logger.warn('scramble-cli bundle patch failed node --check; running the stock bundle', {
      bundlePath,
      siblingPath,
      detail: check.detail,
    });
    return { launcher, applied: [], notes };
  }

  // A content fingerprint of the STOCK bundle this patch was derived from — not a security control
  // (the structural anchors + node --check + equivalence proofs are), but the only way to later
  // correlate "a patch regression was reported" with "which exact vendor build it happened against",
  // since the regexes are deliberately version-agnostic and this module keeps no version allowlist.
  const stockFingerprint = createHash('sha256').update(stock).digest('hex').slice(0, 16);
  deps.logger.info('scramble-cli bundle patched', { bundlePath, siblingPath, applied, stockFingerprint });
  return { launcher: { binary: deps.execPath, prefixArgs: [siblingPath] }, applied, notes };
}
