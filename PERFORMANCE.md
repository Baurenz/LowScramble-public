# PERFORMANCE — how LowScramble moves bytes fast (and reliably)

*Engineering foundation for throughput. Derived from CPU profiling, static analysis of the vendor
`@scramble-cloud/cli` bundle, a 5-agent research workflow, and live measurement on 2026-07-23
(Windows/"Workstation", Ryzen 7 PRO 5875U). Narrative + full measurement tables live in the Obsidian vault
`features/Throughput-and-Quota.md`; this file is the actionable, version-controlled engineering spec that
travels with the code. Re-verify against the exact CLI version each finding was derived from
(Workstation 0.0.12 / homeserver-latest 0.0.13); diff the npm tarball on every vendor bump.*

## The one fact everything descends from

Each `scramble-cli webdav` bridge is a **single-threaded Node.js process** doing all E2E crypto +
obfuscated-JS framing on **one core**. The cipher is **<0.3 %** of transfer time (measured: AES-256-GCM
1541 MB/s, AES-128 1572, ChaCha 1338 — a shorter/weaker cipher saves ≈0). Therefore:

- **Parallelism can ONLY come from multiple bridge PROCESSES** — never more `--transfers` against one
  bridge (they queue on its one core), never a faster cipher, never a different hostname
  (`storage.scramble.cloud` == `api.scramble.cloud` == the same IP `141.95.100.220`; the "storage LB" is
  not a distinct path — **do not chase it**).
- **Never weaken encryption for speed.** It isn't the bottleneck and it's hard-coded AES-256-GCM anyway.
- The wire is never the limit; **cores × per-core crypto/decode speed** is.

## The reliable farm — the architecture LowScramble should implement

N isolated bridges, **each independently logged in**, behind one rclone-per-bridge, driven by disjoint
file shards, with **completion defined by a verify pass, never an exit code.** Six invariants:

1. **Isolation.** Each bridge gets its own state dir with **both** `HOME` and `USERPROFILE` pointed at it
   (win32 `os.homedir()` follows `USERPROFILE` and *ignores* `HOME` — set both or state splits and the
   farm clobbers the primary session), its own port, its own `scrambleK:` webdav remote. Per-process
   caches / the 250 ms metadata limiter / the `downloadingFiles` dedup map then cannot couple bridges.
2. **FRESH LOGIN per bridge — never a copied `session.json`. This is the reliability keystone.** The
   `SessionKey` is a *rolling* token (any response can carry `NewSessionKey` and rotate it). With a shared
   session, when one bridge rotates the key the others present a stale one → server errors → the bundle's
   `downloadChunkWithRetry` backs off 2ⁿ×1000 ms (up to 8 tries ≈ 255 s) and the in-order window=3
   consumer head-of-line-blocks → **aggregate collapses to ~1.8 MB/s, and a part that outlasts 8 retries
   aborts the file (partial cache unlinked → HTTP 500 → rclone drops it).** This is the single root cause
   of BOTH the N=6 download drop AND the historical 22/24-file upload loss. A fresh `scramble-cli login`
   per bridge mints an independent key so rotations stay within a bridge. **Verify once that the account
   tolerates N concurrent sessions** (after N logins, each still lists AND the primary session survives).
3. **Deterministic disjoint size-balanced sharding** (greedy longest-processing-time by bytes). Prefer
   many small files per shard over one giant file (one stalled part freezes only its own file).
4. **`--transfers` = the bridge's internal window, no higher: 3 download / 2 upload per bridge.** Scale by
   adding bridges, not connections.
5. **Success is a verification, at two different price points — use both.**
   - **Cheap, mandatory, every run:** size-only `rclone check --size-only` — WebDAV/CLI expose no content
     hash, so this is the fast completeness gate; a shard passes only if exit 0 AND zero missing/differ
     AND transferred==count.
   - **Still cheap, stronger, for anything that isn't disposable benchmark data:** LowScramble keeps its
     own **BLAKE2b-512** manifest (`crypto.createHash('blake2b512')` — Node built-in, no new dependency,
     ~2-3x faster than SHA-256, safe on the DS220j with zero native-addon risk) of `(path, size, hash,
     mtime)`, written while reading the source for upload and checked while writing the destination on
     download — it rides an I/O pass that's already happening, so it costs nothing extra. This is a
     *transfer-time* check (both copies of the bytes are already in hand); verifying data already at rest
     on Scramble needs a real download (`rclone check --download` is the no-manifest-needed escape hatch)
     — treat that as a separate, low-frequency background job, not part of every sync.
   - **Backstop:** AES-GCM tag auth on any future download fails LOUD on a bit-flip that somehow passed a
     size check — never silently wrong.
6. **Idempotent diff-and-heal**, direction-aware: re-login the bridge, then **download** = re-fetch
   (overwrites local, never touches cloud); **upload** = `rclone copy` (size-compare, **NOT** a blind
   re-upload — a fresh upload mints a new FileID = duplicate). Success only when the whole master list
   verifies with `Errors:0`. Persist a `(path,size,status)` manifest for crash-resume. Blast-radius caps:
   `--timeout 120s --contimeout 30s --retries 3 --retries-sleep 10s --low-level-retries 10`.

### Per-device N (bind to the limiting resource; always fresh logins)

| Device | Binding limit | Download N | Upload N | Notes |
|---|---|---|---|---|
| Ryzen 7 PRO 5875U (8c/16t, 15 W) | thermal envelope | 4–5 (test 6) | 4 | 15 W can't sustain 8 hot cores |
| homeserver i5-6500T (4c/4t, 35 W) | cores | 3–4 | 3 | 35 W holds clocks; leave 1 core for rclone/OS |
| DS220j (ARM A53, 512 MB) | **RAM** | 2 | 1–2 | `--max-old-space-size=128` per bridge; an OOM-killed bridge is how a file goes missing |

## The vendor-bundle patches (managed prerequisite, never committed)

Small, provable, **fail-loud** edits to the user's own installed bundle. Each is proven byte-identical
offline and gated behind a marker + a final `node --check`; structural (shape-matched) anchors so they
survive the obfuscator reseeding identifiers per build; regenerated on every vendor version bump; falls
back to stock on any mismatch. **NEVER commit any copy of the vendor bundle (patched or stock) to git**
(`.gitignore` excludes `scramble-cli*.js`); patch the installed artefact in place.

| Patch | What | Proof | Effect |
|---|---|---|---|
| Decoder | memoize the obfuscation string-decoder (was 46 % of CPU) | live, byte-verified | ~2× |
| base64 | `bytesToBase64`/`base64ToBytes` → native `Buffer` | 1398 cases, ciphertext-agnostic | single-file **download 13→41 MB/s**; no upload help |
| Upload cipher-input | skip the identity `stringToBytes(bytesToString(chunk))` round-trip, feed chunk bytes straight to AES-GCM (2 edits: an `instanceof Uint8Array` guard in `encrypt` + drop `bytesToString` at the call site) | 60 cases / 4.5 MB, AES ciphertext+tag bit-identical | ~1.5–3× single-bridge **upload** (largest on weak CPUs) |

Reference implementation of the patcher on Workstation: `~/.scramble-cli/patch-bundle.ps1` (markers
`enable-base64-patch`, `enable-upload-patch`). LowScramble must ship this as a managed prereq —
`BridgeSupervisor` spawns `binary` as an executable, so it needs a `node <patched-bundle.js>` interpreter
wrapper to run a `.js` bundle (see `packages/core/src/transport/BridgeSupervisor.ts`).

## Dead ends (killed with evidence — do not re-litigate)

- Weaker/shorter-key cipher: 0.3 % of time, saves ≈0, hard-coded, and loses security.
- `storage.scramble.cloud`: same IP as api — no alternate path. `login --server` would break auth.
- `--transfers 32` / `--checkers 16` / `--multi-thread-streams` / `--buffer-size 64M` / `--fast-list`:
  inert or harmful against a single-threaded loopback bridge; `--transfers 32` was measured slower AND
  lost data. A remote WebDAV URL: there is none (loopback `127.0.0.1:1900` only).
- Making the vendor bundle itself multi-threaded: high-risk retrofit into obfuscated crypto code for
  little gain over the process farm — not worth it.

## The improvement roadmap (standing track — "don't sleep on it")

1. **Surgical bundle patches** (cheap, ongoing): decoder ✓ base64 ✓ upload ✓; next candidates only if a
   fresh CPU profile shows them. Diminishing returns after ~3.
2. **Load-balancing proxy wrapper** (near-term, high value): a small local reverse-proxy presenting ONE
   WebDAV endpoint to rclone/drive and fanning out to a farm of N pre-logged-in bridges (round-robin,
   per-file affinity, health + re-login, verify+heal built in). Makes multi-process parallelism invisible
   — the daemon should own this (it already supervises one bridge; this supervises N + a front door).
3. **Native Scramble client** (endgame, where near-line-speed lives): reimplement the protocol natively
   (Go/Rust or Node worker-threads), dropping the vendor bundle from the byte path. Already
   reverse-engineered: `UploadFilePart`/`DownloadFilePart` format, session + rolling-`SessionKey`,
   10,000,000-byte chunks, per-chunk CheckSum, AES-256-GCM + 12-byte IV + FileKey-derived key, api/storage
   hosts. Uses all cores in one process with native crypto and zero JS marshalling → bounded by the CPU's
   ~1500 MB/s cipher rate (the network, not the client). Security-critical (holds keys) → needs its own
   ADR + spec + adversarial review. Removes the re-patch-on-update tax and the obfuscated-binary fragility.

## Measured numbers (Workstation, noisy — ratios are solid, absolutes are a data point)

- Download: single bridge 17 MB/s (many files) / 41 (one big file, base64-live); farm (copied session)
  N2=41, N3=51, N4=36–59, N6=**dropped a file** (shared-session bug — fresh logins fix it).
- Upload: single bridge 5.36 → **6.82 MB/s with the upload patch live (1.27× on the Ryzen)**, byte-exact
  round-trip verified (1 MB + 128 MB). The Ryzen gain is small because upload here is gated by network
  RTT + the 2-concurrent-chunk window, not per-byte JS; the research 1.5–3× applies to the weak nodes
  (homeserver/NAS) — the actual ship targets. To reach 20 MB/s upload: this patch (~6.8) × a fresh-login
  farm at N≈3.
- Realistic reliable ceilings on the 15 W Ryzen: **~50–60 MB/s down, ~15–20 MB/s up.** Gigabit is NOT
  reachable on a 15 W client-side-crypto pipeline; a strong desktop gets closer; a phone gets less.
  homeserver is NOT faster (fewer/weaker cores) but is the ideal 24/7 **background-upload offload** so no
  interactive device waits.

## Where this lands in the code

- `packages/core/src/transport/BridgeSupervisor.ts` — supervises the bridge; extend to a **farm** (N
  fresh-login bridges) + the `node <patched-bundle>` interpreter wrapper.
- `packages/core/src/sync/args.ts` — clamp `--transfers` at the window (3 dl / 2 up); deny the dead-end
  flags; add the verify+heal + `--timeout`/backoff rails.
- `packages/core/src/sync/SyncEngine.ts` — classify `DailyUploadQuotaExceeded`/`FileSizeLimitExceeded`
  (403) as non-retryable terminals; make "success" a size-verify over the master list, not an exit code.
- New: a small BLAKE2b-512 manifest module (path/size/hash/mtime, hashed inline during upload-read and
  download-write) that `SyncEngine` consults for the stronger per-file verify pass described above.
- Quota is a daily BUDGET (70 GB/day), not a rate cap: run interactive transfers at full burst; apply a
  `--bwlimit` rail only to continuous backup/imaging jobs.
