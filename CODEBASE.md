# CODEBASE.md — LowScramble

<!-- auto-loaded every session via @CODEBASE.md import in CLAUDE.md -->
<!-- last updated: 2026-07-22 -->

A cross-platform, end-to-end-encrypted sync & backup client for Scramble Cloud. TypeScript
monorepo, headless-first: a Node daemon does the real work, a thin Electron shell is the GUI. See
the Obsidian vault (`~/obsidian/LowScramble/HQ.md`) for architecture/decisions/roadmap — this file
is the code map only.

## Quick lookup — "I want to…"

| Task | Files to read |
|------|--------------|
| Understand the domain model | `packages/core/src/vaults/types.ts` (`Vault`, `VaultMode`, `VaultState`), `packages/core/src/settings/types.ts` (`GlobalSettings` vs `DeviceSettings` — secrets excluded *by type*) |
| Work on secret storage | `packages/core/src/secrets/SecretStore.ts` (interface), `EncryptedFileStore.ts` (headless, argon2id+XChaCha20-Poly1305), `OsKeychainStore.ts` (desktop, `@napi-rs/keyring`), `factory.ts` (backend selection + passphrase resolution) |
| Work on the control API | `packages/ipc/src/index.ts` (typed contract: `ControlRequest`/`ControlResponse`/`ControlEvent`), `server.ts` (`ControlServer` — binds Unix socket + optional Tailscale TCP), `client.ts` (`ControlClient`), `socketPath.ts` (transport targets, `assertTailscaleRange`) |
| Work on the sync engine | `packages/core/src/sync/` — `args.ts` (**the exact rclone argv for both modes; read this first**), `SyncEngine.ts` (queue, resync gate, cancel, progress), `logParse.ts` (`--use-json-log` → events), `ConflictStore.ts` (ADR-0005 conflicts + resolution), `Scheduler.ts` (intervals, jitter, backoff), `runner.ts` (one-shot child process), `types.ts` |
| Change a sync flag (bisync/backup) | ONLY `packages/core/src/sync/args.ts`, and update the exact-argv assertions in `sync/args.test.ts` in the same commit. Every flag there is load-bearing for ADR-0005 |
| Supervise an external process | `packages/core/src/process/index.ts` — `SupervisedProcess` (spawn, bounded log ring buffer, health check, backoff + crash-loop breaker, kill-tree on POSIX **and** Windows) |
| Drive rclone | `packages/core/src/rclone/` — `RcloneDaemon.ts` (supervised `rclone rcd`, ephemeral loopback port, no config file), `RcClient.ts` (typed rc calls + `RcError`), `env.ts` (pure `RCLONE_CONFIG_*` builders), `obscure.ts` (in-process `rclone obscure`), `redact.ts`, `types.ts` (rc payload shapes, all verified live) |
| Tune transfer performance / understand the throughput cap | `packages/core/src/sync/args.ts` (extraArgs / `FORBIDDEN_EXTRA_FLAGS` — clamp `--transfers` at 8), `packages/core/src/transport/BridgeSupervisor.ts` (the CPU-bound bridge). **The bottleneck is the bridge, not rclone or the link** — vault `features/Throughput-and-Quota.md`, `DECISIONS.md` ADR-0011 |
| Work on the Scramble WebDAV bridge | `packages/core/src/transport/BridgeSupervisor.ts` — supervises `scramble-cli webdav` on loopback; password injected via `SCRAMBLE_WEBDAV_PASSWORD` (never argv, never a file); `probeBridge()`/`verdictForProbe()` separate "401 / logged out" (never restart) from "socket gone" (restart) |
| Define rclone remotes for the unlocked vaults | `packages/core/src/transport/RcloneRemotes.ts` — `baseRemoteEnv()`, `vaultCryptRemoteEnv()`, `buildVaultRemoteEnv()` (crypt-over-webdav, remote-name collision checks), layered on `rclone/env.ts` |
| Work on settings persistence | `packages/core/src/settings/paths.ts` (config root + per-pair bisync workdir, `SCRAMBLESYNC_CONFIG_DIR` override), `atomicWrite.ts` (temp+fsync+rename, `AsyncQueue`), `migrations.ts` (v1→v2 + repair-don't-crash), `guards.ts` (`assertGlobalIsSyncSafe`), `SettingsStore.ts` |
| Work on vaults / folder pairs | `packages/core/src/vaults/VaultManager.ts` (assembles `Vault` = `GlobalVaultDef` + `FolderPair[]` + SecretStore state; create/update/remove, addFolder/updateFolder/removeFolder, unlock/lock/forgetKey, `cryptMaterial()`), `vaults/types.ts` (`VaultEncryption` — read the ADR-0014 note first), `vaults/validation.ts` (overlap + traversal rules) |
| Work on alerts / central monitoring (logged out, stale restore point, failed backup, machine silent) | `packages/daemon/src/alerts.ts` (**pure `evaluateConditions` + `AlertMonitor` state machine + Resend sender**; read the module doc first), `heartbeat.ts` (the daemon's `HeartbeatReporter` + the strict `parseHeartbeat` + `heartbeat.json` loader; wired by `daemon.ts` `#startHeartbeat`), `hub.ts` (**`MonitorHub`: the receiver, one `AlertMonitor` per machine, offline detection, standby gating — read its module doc first**), `notifyLog.ts` (**optional hub hand-over**: append-only alert log served at `GET /v1/alerts` behind its own token; with `notify` set in monitor.json warn alerts and resolved go there instead of mail, urgent ones are mailed AND logged), `monitorMain.ts` (the service entry), `packages/daemon/monitor/` (example configs, systemd unit, README). **A machine never sends mail and holds no mail key**; the monitor (always-on host) does |
| Work on event-triggered sync of a direct pair (local watcher, ssh hint session, after-change hook) | `packages/core/src/direct/events/` — `config.ts` (**the `events` block: strict validator, `hasEventEdges`, `safetyIntervalSecOf`; read first**), `DirectEventSync.ts` (per-pair orchestration, all OS access injected), `localWatcher.ts` (`fs.watch` recursive, UNC refused, rclone artefacts + pair excludes ignored, re-arm with backoff), `hintSession.ts` (one `ssh … <cmd> wait <topic>` child, `hint <seq>`/`ping` protocol, 60 s silence kill, backoff resets only after a stable talking session), `ssh.ts` (**hardened argv — security review starts here**: `-F none`, pinned known_hosts only, `--` before the destination, `resolveSshBinary` = env override or a FIXED system path, never PATH, `runSshCommand` with timeout + abort), `coordinator.ts` (debounce 5 s/60 s, in-flight collapse into ONE follow-up run, ≥ 30 s between event-launched starts, failure backoff, no follow-up after a cancel, after-change throttle that kills its child on stop, wake detector), `localWatcher.ts`'s glob matcher is a linear, sparse NFA simulation (the regex version was a ReDoS), capped per pattern (512 chars / 32 wildcards), in total (`WATCH_GLOB_STATE_BUDGET`, patterns past it are skipped and reported once) and per event (`WATCH_GLOB_STEPS_PER_EVENT`; exhausted = treated as a real change). Edge liveness: the 6 h safety interval applies only while EVERY configured edge is live (watcher armed, hints heard from within 5 min) — `DirectEventSync.hasEdges` + the `edgesChanged` port, which resets the pair's scheduler state on each flip. **ADR-0007 addendum:** over any non-local transport the handler refuses EVERY `events` change (incl. `null`) and any `direct.target.update` of host/port/sshUser/sshKeyPath/knownHostsFile or `direct.target.remove` for a target an `events` block references (`ControlRequestMeta.transport` in `ipc/server.ts`, checks in `handler.ts`, `DaemonPorts.directTargetUsedByEvents`) and never echoed back (status/responses carry `DirectPairEventsInfo`, `redactDirectPairEvents`), `timing.ts`, `testFakes.ts`. Daemon side: `daemon.ts` `#eventSync`, `#launchDirectForEvent` (never `directSyncNow` — no scheduler reset), `directPlanBuckets` (event-driven pairs get their own bucket at the safety interval), the `job.finished` hook. Change counts for the hook: `SyncJobResult.changes` + `resultChangedFiles` (`sync/types.ts`). Persisted on `DirectDestination.events` (`migrations.ts` `parseSyncDestination`, dropped with a repair if invalid). Vault: `features/Event-Triggered-Sync.md` |
| Work on the daemon | `packages/daemon/src/daemon.ts` (**the composition root — read this first**: settings → secrets → vaults → bridge → rclone → engine → scheduler → control server, plus `applyRemotes()`/`resolveSyncTarget()`), `handler.ts` (every `ControlRequest` op, validation, back-pressure), `ports.ts` (the interface the handler is written against), `index.ts` (flags, signals, crash handlers) |
| Add a new control-API operation | Add the variant to `ControlRequest` in `packages/ipc/src/index.ts`, then to `CONTROL_OPS` + the `switch` in `packages/daemon/src/handler.ts` and the `DaemonPorts` method it calls (both fail the build until you do), implement it on `Daemon`, add a `packages/cli` command |
| Map a core error to a control error code | `packages/daemon/src/errors.ts` — `BY_NAME` / `BY_SYNC_FAILURE` / `BY_ERRNO`; anything unmatched becomes `internal` + a log reference, never a raw message |
| Work on the daemon's fs picker | `packages/daemon/src/fsBrowse.ts` — directories only, `realpath` first, symlinks may not leave the listed dir, `readable:false` instead of throwing, entry cap |
| Work on daemon logging / redaction | `packages/daemon/src/logging.ts` (NDJSON + rotation + two-pass redaction), `sanitise.ts` (`stripSecrets` for `settings.get`) |
| Work on login / session | `packages/daemon/src/session.ts` — `scramble-cli login` driven over **stdin** (no password flag exists); a 2FA prompt keeps the child alive between `login` and `login.verify` |
| Install / run the daemon as a service | `packages/daemon/systemd/README.md`, `scramblesync.service`, `launch.sh` (resolves node + puts its bin dir on PATH for `scramble-cli`) |
| Work on the CLI | `packages/cli/src/` — **fully implemented**, ~3k lines: `args.ts` (parsing), `run.ts` (every command incl. `--follow`), `format.ts` (tables, `isTerminalPhase`), `connect.ts`, `help.ts`. Not a stub |
| Work on the daily-upload allowance | `packages/core/src/sync/UploadLedger.ts` (rolling-24 h counter + reservations + `headroom()`), `QuotaHoldStore.ts` (why a pair is held, persisted), `SyncEngine.ts` `#checkQuota` (the `--dry-run` estimate + the ceiling), `daemon.ts` `#choicesFor`/`decideQuotaPlan`/`#holdFor`. Wire shapes: `PairHold`, `SyncPlanInfo`, `UploadQuotaStatus`, `QuotaChoice` in `packages/ipc/src/index.ts` |
| Work on machine backups (restic restore points) | `packages/core/src/backup/` — `types.ts` (`MachineBackup`, the settled constants, `mergeMachineExcludes`), `ResticRunner.ts` (**every restic argv + the `--json` protocol + exit-code verdicts; read this first**), `MachineBackupManager.ts` (CRUD in `DeviceSettings`, `recordRun` is the only writer of `firstSnapshotAt`). Vault spec: `features/Machine-Restore-Points.md` |
| Work on restore proofs ("was this restore point ever TESTED?") | `packages/core/src/backup/proof.ts` (**pure: tiers readable<restored<booted<drilled, budgets, `buildProof` (daemon stamps `at`), `summariseProofs` (fresh/stale/failed/untested), read the module doc first**), `MachineBackupManager.recordProof`, control op `backup.proof` (`handler.ts` `restoreProofReport` allowlist → `Daemon.recordMachineProof`), status field `MachineBackupStatus.proof` (absent = older daemon = unknown, never green), CLI `lowscramble proof` + `verify --record [--record-to <tailnet-ip>]` (`verify.ts`, `run.ts` `recordProof`; token `$SCRAMBLESYNC_RECORD_TOKEN`), UI `apps/desktop/src/lib/proofLine.ts`. Plan: vault `features/Restore-Proof-Plan.md` |
| Work on the machine-backup executor / the quota brake | `packages/daemon/src/machineBackups.ts` (**the decisions, pure and tested**: `decideQuotaBrake`/`shouldStopForQuota`, `nextMachineRunAt`, `machineHold`, `seedProgressFor`, `failedRunLogTail` — restic's last lines of a FAILED run reach the daemon log at warn, status frames dropped, `captureRestic`), then `daemon.ts` `#startMachineRun`/`#pollQuotaBrake`/`#settleMachineRun`/`#machineTick`. The brake reads Scramble's **account-wide** figure via `#uploadStatus()` and REFUSES to run without it |
| Auto-detect which daemon mounts a storage device (NAS) | `apps/desktop/electron/storageProbe.ts` — probes conventional mount points via `fs.list`; **an existing-but-empty directory is rejected** (an unmounted mount point looks identical otherwise). ⚠ `apps/desktop`'s `test` script (`scripts/test-renderer.mjs`) runs the renderer's `src/**/*.test.ts` (esbuild-bundled, `@/` alias resolved) plus an explicit ALLOWLIST of pure electron tests (`PURE_ELECTRON_TESTS`: `updateGate.test.ts`, `updateRelaunch.test.ts`) — every other `apps/desktop/electron/*.test.ts` imports `electron` and does NOT run under `npm test`; a new pure one has to be added to that list (and to `tsconfig.test.json`) by hand |
| Work on auto-update, or cut a release | `apps/desktop/electron/autoUpdate.ts` (**read the module doc first** — why the feed is the PUBLIC MIRROR and not this repo, the drain-then-swap sequencing, and the unattended "install at a quiet moment" mode), `updateGate.ts` (**pure**: is now a good moment — nothing transferring on THIS machine's daemon, nobody at the window), `updateRelaunch.ts` (Windows: bring the app back after a silent install through the logon task, no UAC prompt), `DaemonBridge.requestLocal` in `daemon.ts` (a bounded request to the LOCAL daemon whatever the window is connected to), `apps/desktop/electron-builder.yml`'s `publish` block, `scripts/release.sh` (`npm run release -- <version>`). This repo has **no** release workflow on purpose: it structurally cannot publish |
| Work on the metered-connection gate (machine backups hold on a phone hotspot / metered link; 48 h → ask) | `packages/core/src/network/networkCost.ts` (**pure reading**: Windows WinRT cost via a fixed PowerShell script, NetworkManager, tether heuristic, overrides; `unknown` = go), `packages/daemon/src/networkGate.ts` (**pure deciding + the persisted `network-gate.json`**: 48 h clock, 12 h allowance, 24 h snooze, trusted networks), `daemon.ts` `#networkReading`/`#networkGateDecision`/`#meteredTick`/`networkStatus`/`networkDecide` + the gate at the top of `#spawnMachineRun`, ops `network.status`/`network.decide` in `handler.ts`, UI `apps/desktop/src/components/backup/MeteredDecisionDialog.tsx` + `MeteredDecisionHost.tsx` (opens itself when `hold.needsDecision`), `src/lib/meteredGate.ts`. Vault: ADR-0020. **Machine backups only** — folder syncs are not gated |
| Make a device setting settable over the control API | `DeviceSettingsPatch` in `packages/ipc/src/index.ts`, then `SETTINGS_PATCH_FIELDS` + `settingsPatch()` in `packages/daemon/src/handler.ts`, `Daemon.patchSettings` in `daemon.ts`, `DEVICE_SETTINGS_FIELDS` + `deviceSettingsPatch()` in `apps/desktop/electron/validate.ts`, and `SETTINGS_KEYS` in `packages/cli/src/args.ts`. **All five, or the field is not settable** — see the invariant below |
| Work on the desktop GUI (stub) | `apps/desktop/electron/main.ts` (hardened `webPreferences`), `preload.ts` (contextBridge — currently commented-out TODO). No build tooling wired up yet |
| Understand what a version number means here | `scripts/build-stamp.mjs` (writes the gitignored `build-stamp.json`: commit sha + build time), `packages/daemon/src/version.ts` (reads version + stamp off the artefact at runtime — **never a literal**), `BuildStamp`/`DaemonStatus.build` in `packages/ipc/src/index.ts`, `parseBuildStamp`/`shortCommit` in `packages/ipc/src/guards.ts`, `apps/desktop/electron/buildStamp.ts` (the app's OWN stamp), `apps/desktop/src/components/primitives/VersionTag.tsx` (the hover) |
| Change TS compiler settings | `tsconfig.base.json` (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) — every package's `tsconfig.json` extends this |
| Run the test suite | `npx tsc -b --force packages/core packages/ipc packages/daemon packages/cli` then `node --test "packages/{core,ipc,daemon}/dist/**/*.test.js"`. ⚠ **`apps/desktop` is NOT in that `tsc -b` chain** — it has its own project refs and must be checked separately with `npm run typecheck -w @lowscramble/desktop`. Any change to `packages/ipc`'s wire types can break the renderer while the command above prints nothing (it did, for `SyncPhase`'s `blocked` arm). Renderer logic tests (`fleetHealth` verdicts): `npm test -w @lowscramble/desktop`; the same typecheck also covers them via `tsconfig.test.json` |

## Directory map

```
packages/
  core/        the engine — no UI, no transport-specific server code
    src/
      vaults/    domain types + VaultManager + validation                ← implemented
      secrets/   SecretStore + EncryptedFileStore + OsKeychainStore + factory  ← implemented
      settings/  types + paths + atomic writes + migrations + SettingsStore    ← implemented
      transport/ BridgeSupervisor + RcloneRemotes (vault→env)  ← implemented
      sync/      SyncEngine + ConflictStore + Scheduler + args/logParse   ← implemented
      direct/    SSH/SFTP targets that never touch Scramble Cloud       ← implemented
        events/  event-triggered sync: watcher, ssh hints, after-change ← implemented
      backup/    machine restore points: restic argv/env + manager      ← implemented
      process/   SupervisedProcess: spawn, health, backoff, kill-tree   ← implemented
      rclone/    rc client + supervised `rclone rcd` + env builders     ← implemented
      imaging/   Phase-2 interfaces — STUB
  ipc/         control-API contract + transport (Unix socket + Tailscale TCP)  ← implemented, hardened
  daemon/      composition root + ControlHandler + logging/fs-picker/session + systemd unit  ← implemented
  cli/         headless control surface — STUB (prints "not implemented")
apps/
  desktop/     Electron thin client — STUB (no build tooling yet)
```

## Key invariants (don't violate without reading the ADR first)

- **`settings.set` never accepts a write it will not perform.** Both gates (`settingsPatch()` in
  the daemon, `deviceSettingsPatch()` in the desktop main process) rebuild the patch field by field
  from an explicit allowlist, so a field missing from that list is *silently dropped* and the caller
  is told `ok`. Both therefore REFUSE an unknown field by name (`bad_request`) instead. This was not
  hypothetical: `patch: {device: {resticPath: …}}` answered `ok` and wrote nothing while the daemon
  reported "restic could not be started", and the desktop gate dropped `quotaCeilingFraction`, so
  the Settings screen's "size of a day" slider saved successfully and changed nothing. A field that
  is saved but not yet live comes back as `restartRequired` — "saved" and "in effect" are different
  facts and the API states which one it means.
- **Releases are published from the PUBLIC MIRROR, never from this private repo.** A private-repo
  update feed needs a GitHub token inside the shipped app, which is a published credential rather
  than a secret; and building from the mirror makes "nothing personal ships" a property of the
  pipeline (`scripts/sync-to-public.sh` runs first) rather than of somebody remembering. Hence no
  `.github/workflows/` here and no publish token here. See `apps/desktop/electron/autoUpdate.ts`.
- **Secrets never in `rclone.conf`, never committed.** `packages/core/src/secrets/` is the only
  place they're allowed to live at rest. See vault `DECISIONS.md` ADR-0002/0003.
- **Our own crypt layer is opt-in; a vault defaults to Scramble's E2E alone** (ADR-0014).
  `Vault.encryption` is `'scramble'` (an rclone `alias` remote, no key of ours, always `unlocked`,
  no `cryptKeyRef`) or `'passphrase'` (the crypt remote). **Anything ambiguous migrates to
  `'passphrase'`** — reading a crypt vault as plain would sync ciphertext as if it were files, while
  the reverse only fails to decrypt. `UnlockedVaultRemote` is a discriminated union so the plain
  variant has no password field to leak. Branch on `vault.encryption` before ever calling
  `cryptMaterial()`, which throws for a `scramble` vault rather than returning something empty.
- **Control API is transport-pluggable but never network-exposed beyond the tailnet.** Unix socket
  same-host; Tailscale-bound TCP cross-device, `100.64.0.0/10` only, bearer-token mandatory for
  TCP. See `packages/ipc/src/socketPath.ts` `assertTailscaleRange` + vault `DECISIONS.md` ADR-0004/0007.
- **`global.json` is the only file that leaves the machine.** It may never contain a local path or
  a secret — enforced at runtime by `assertGlobalIsSyncSafe` on every save, not just by the
  disjoint `GlobalSettings`/`DeviceSettings` types. Remote paths are stored slash-free
  (`vaults/photos`, never `/vaults/photos`) precisely so the guard can treat any leading `/` as a
  violation.
- **Sync roots may never nest.** `VaultManager.addFolder` rejects a `localPath` that equals,
  contains, or sits inside any other pair's root **on realpaths, across all vaults** — nested
  bisync baselines re-propagate each other's deletions. Same rule for `remoteSubpath` within a
  vault, and for `scrambleRemotePath` across vaults.
- **Sync conflicts never guess a winner.** `--conflict-resolve none --conflict-loser num`, keep both
  sides (`.conflict1` = this device, `.conflict2` = the vault; both end up on both sides). See vault
  `DECISIONS.md` ADR-0005. `ConflictStore.resolve()` is the ONLY code in the engine that ever picks
  one version over another, and only on an explicit user choice.
- **Sync runs through the rclone CLI, not the rc API.** `sync/bisync` over rc has **no reachable
  `--max-delete`** — the threshold is pinned at 0 %, so no deletion could ever propagate — and rc
  drops the run log entirely on failure. Rationale and measurements are in
  `packages/core/src/sync/args.ts`'s module docs. `rclone rcd` stays for health/version/browsing.
- **A pair never syncs two-way before an explicit resync.** `SyncEngine` refuses (`needs-resync`)
  *before* spawning rclone, because with `--resilient` rclone itself reports the missing baseline as
  "retryable", which would have the scheduler retry forever. Resync is a separate method the
  scheduler cannot reach.
- **Every workspace ships ONE version, and no file hard-codes it.** `packages/{core,ipc,daemon,cli}`
  and `apps/desktop` are bumped together — one release, one number — so a mismatch between two of
  them is real news rather than the old accident where a 0.3.0 app reported a 0.0.0 daemon.
  `DAEMON_VERSION` is read from `package.json` at runtime (`packages/daemon/src/version.ts`), and a
  test asserts there is no semver literal in that file at all: matching today proves nothing, since
  a hand-copied literal also matches until the next release. Because one number no longer
  identifies a build, each artefact also carries a **build stamp** (commit sha + ISO build time)
  written by `scripts/build-stamp.mjs` from the package's `prebuild`, sent on the wire as
  `DaemonStatus.build`, and shown in the GUI as the tooltip on the version. ⚠ The stamp is written
  by `npm run build`, NOT by a bare `tsc -b` — a dev tree recompiled that way keeps the previous
  stamp; a missing or malformed stamp is always "unstamped", never an error.
- **Security-critical code (crypto, secrets, IPC) gets an adversarial multi-agent review before
  push**, not just a self-review. Caught 19 real defects across two rounds in this project's first
  day. See `CLAUDE.md`.

- **Exactly one `scramble-cli webdav` bridge per `~/.scramble-cli` state dir per machine.**
  Concurrent writers over one client state dir silently lose data (8-bridge test: 22 of 24 files
  gone, 808 client-side `MustUpdateFileManager` errors, ZERO API 4xx/5xx — client-index corruption,
  NOT a server concurrency bug). `BridgeSupervisor` copies `process.env` (shared HOME -> shared state
  dir) and has no EADDRINUSE/adopt handling — guard on the resolved state dir (warn, don't brick a
  manual bridge) and reap the child on daemon exit. See vault `DECISIONS.md` ADR-0011,
  `features/Throughput-and-Quota.md`.
- **The vendor bridge's single-core CPU is the throughput ceiling — no rclone flag raises it.** 46%
  of the bridge's CPU is its own JS obfuscation string-decoder (AES-GCM is 0.8%); a memoization
  patch of the *installed* bundle ~2x'd throughput. `--transfers`/`--checkers` etc. only pile work
  onto one Node process. `--transfers 32` was MEASURED slower AND lost a file; cap at 8. The daily
  **70 GB/day upload quota** (0.81 MB/s sustained) is the real long-run cap: `DailyUploadQuotaExceeded`
  (403) and `FileSizeLimitExceeded` are **non-retryable terminals**, never the retryable `rclone-error`
  path. See ADR-0011.

## Gotchas

- **Mail comes from ONE central monitor, never from a machine — and silence is the signal.** A laptop
  cannot report that it is off, asleep or off the tailnet, so daemons only push a heartbeat
  (`heartbeat.json`, once a minute) and `hub.ts` judges what it receives *and what it stops
  receiving*. The monitor names a machine by the **token** it presented, never by the payload (a
  stolen laptop must not report as homeserver). Rules that only make sense together: silence is measured
  from the later of the last heartbeat and the monitor's OWN start (a monitor reboot is not every
  machine going dark); a machine silent for more than 10 min is shown to its `AlertMonitor` as
  `'unknown'` (open conditions stay open — neither "resolved" nor newly raised on a guess) and the
  only live condition is `offline`, whose allowance is per machine (`offlineAfterHours`: homeserver 2,
  a laptop 72). A `standby` monitor on a second host stays silent while the primary answers
  `/healthz` and speaks after `takeoverMinutes`; a duplicate mail around a switch-over is accepted,
  a missing one is not. The listener binds loopback or a 100.64.0.0/10 literal only.
- **Four rules in `hub.ts` that only make sense together.** (1) *Blind mode:* when a machine's last beat
  is stale (older than `min(10 min, its allowance)`) its `AlertMonitor` is told `blind` — open conditions
  stay open, a never-mailed condition's grace is frozen (not run down by silence), nothing is pruned or
  resolved, and only `offline` is judged. "I can't see it" must never read as "it recovered". (2) *Silence
  floor:* silence is `now - max(lastSeen, floor)`; the floor is the monitor's own start — except 0 for a
  machine that was ALREADY past its allowance at the monitor's last persisted round (`lastTickAt`), so a
  restart neither resolves nor re-raises an open offline. (3) *Mail budget:* 12 mails/hour per machine,
  then ONE digest ("unusual number of alerts") and the rest wait — a leaked token that flaps cannot flood
  the inbox. (4) *`/healthz` means "working", not "answering":* 200 only if a round completed in the last
  5 min and fewer than 3 consecutive sends failed — otherwise a standby would stay quiet behind a monitor
  that can't mail. A token is exactly 64 hex chars (`openssl rand -hex 32`); placeholders are refused at
  load. Machine names and `lastRun.message` are stripped of control characters before they reach a mail
  body (a hostile heartbeat must not forge a paragraph in a mail sent from the owner's domain).
- **`index.ts` decides "was I started directly?" on REAL paths (`startedDirectly`).** `import.meta.url`
  is always resolved while `process.argv[1]` keeps the launcher's spelling — the reference install's `~/git` is a
  symlink and `systemd/launch.sh` passes `<dir>/../dist/index.js` — so a plain URL comparison made the
  daemon exit 0 without a word (systemd: "inactive (dead)" after 465 ms). A restart after the guard
  landed (27c7f2b) left homeserver with no daemon until 8e4fd81.
- **Alert timing (per machine, unchanged from the per-daemon design):** a condition must persist past
  its grace (logged-out 10 min, bridge-dead 20 min, failed 30 min, stale 3 h — a laptop off all
  weekend boots "stale"; a gap >30 min between ticks restarts every unsent grace) before the first
  mail, is re-mailed at most every 24 h, and sends ONE "resolved" mail; a failed send is never
  recorded as sent. State is persisted (`alerts-state-<machine>.json`). `upstream-down`, `saturated`
  and quota/user-stopped runs are deliberately NOT alerts. `session.status()` reports
  `loggedIn:false` when the CLI merely times out — flagged `unreadable`, sent as `'unknown'`.

- **Windows launch-at-login is a Scheduled Task, never the Run key.** The exe is
  `requireAdministrator`, and a Run-key entry for such an exe raises a UAC prompt at every login, so
  the machine silently stops backing up after each reboot until someone clicks. `autostart.ts`
  registers a logon task (`HighestAvailable`, interactive token, 20 s delay, no battery/time limits,
  explicit working directory) and removes the old Run entry; first run turns it on (marker file in
  userData records that, so an explicit "off" sticks). Registering needs the elevated process, so
  it only works from the packaged app. A child that inherits an unreadable cwd dies in
  `process.cwd()` (`node:internal/bootstrap/switches/does_own_process_state:142`) — the daemon now
  `chdir`s home when its cwd is unusable and `ScrambleSession` spawns with an explicit cwd; a CLI
  crash at login is `internal`, never `unauthorized`.

- **The local daemon supervisor respawns a *voluntary* `daemon.shutdown` exit within ~500 ms** — it
  cannot tell one from a crash, and that respawn is exactly what makes "Restart daemon (safe)"
  restart something. Any code that drains the daemon in order to then do something else (the
  updater) must latch the supervisor's explicit-stop flag **after** the drain completes, never
  before: `LocalDaemonSupervisor.stop()` terminates the child, which on Windows is unconditionally
  forceful. It also has to poll for the exit faster than that backoff, or a perfectly good drain
  reads as "still draining" (`DRAIN_POLL_MS` in `autoUpdate.ts`).
- **`import { autoUpdater } from 'electron-updater'` type-checks and then throws in the packaged app
  only.** The package is CommonJS with no statically analysable named exports and this workspace is
  `"type": "module"`, so Node's ESM loader cannot provide the named binding — `tsc` and
  `electron-vite build` both stay green. Default-import + destructure.
- **An app update restarts THIS machine's daemon in every connection mode — so the updater talks to
  the local socket, never to `bridge.request`.** `main.ts` starts a local daemon unconditionally and
  force-stops it on quit; `bridge.request` follows whatever the window is connected to. Judging or
  draining through it while the window is on another device would read that device's transfers (or
  nothing, when disconnected) and then `taskkill /F` a local machine backup. `DaemonBridge.requestLocal`
  returns `answered | absent | silent` and only `absent` ("no process is listening": ENOENT /
  ECONNREFUSED / ECONNRESET / EPIPE) counts as exited — a daemon that accepts the connection and does
  not answer is busy or wedged, i.e. alive.
- **An unattended Windows update comes back through the logon Scheduled Task, started by a helper
  that WMI parents** (`updateRelaunch.ts`). NSIS's own relaunch is unelevated and raises UAC for the
  `requireAdministrator` exe, with nobody there to click. A helper spawned straight from the app is its
  descendant: the installer's close-the-app step can reap it, and — worse — Task Scheduler keeps the
  task "running" while anything in its job lives, so the helper's own `schtasks /Run` hits the task's
  `IgnoreNew` policy and does nothing. `Win32_Process.Create` makes `WmiPrvSE.exe` the parent. The
  helper waits for the installer to APPEAR before it waits for it to finish. **Unverified end to end:**
  no real silent NSIS update has run yet.
- **`quitAndInstall()` returning is not "installed".** The daemon was drained and its supervisor
  latched before it; if the installer never takes over, `autoUpdate.ts` restarts the local daemon after
  60 s (`#recoverFromStalledInstall`). Any failure past the drain (helper cannot start, stall) restarts the daemon and re-takes the single-instance lock; an unattended Windows install is only allowed while the logon task exists (no `--force-run` fallback — it would raise an unanswerable UAC prompt), and a daemon this app did not start is never drained. One unattended attempt per version per day is persisted
  (`update-prefs.json`) so an installer that exits 0 without replacing the app cannot loop.

- A vault's crypt `password2` (salt) is **derived from the vault id**, not random — so a
  `ciphertext-only` device can be unlocked with the passphrase alone. Consequence: on such a
  device `unlock()` cannot verify the passphrase and simply provisions the key; a typo only
  surfaces as an rclone decrypt failure on the first listing.
- `SettingsStore` refuses a config file whose `schemaVersion` is NEWER than this build
  (`SettingsSchemaTooNewError`) instead of downgrading it — `global.json` is synced, so a
  round-trip through an old build would push a truncated document to every device.
- A folder pair whose `localPath` is missing at load time is **kept, not dropped** (unmounted NAS
  ≠ removed folder). Existence is only enforced when the pair is added.
- **Vault ids and folder-pair ids are validated as path segments at LOAD time** (`isPathSegment` in
  `settings/paths.ts`), not just where they are interpolated. `id` is an allowlisted field, so a
  `..`-shaped id in the *synced* `global.json` used to survive the loader and then fail
  `assertGlobalIsSyncSafe` on the next save of **any** vault — one bad id from another device froze
  every settings write. A bad vault id is **dropped** (it is the SecretStore key namespace, so
  reassigning would orphan the crypt key); a bad pair id is **reassigned** (it names only the bisync
  workdir, so the pair keeps its folders and just needs a resync).
- `slugifyVaultName` returns `vault-<8 hex>` — not a constant — when a name has no ASCII
  alphanumerics (`写真`, `Фото`). A constant fallback collapsed every non-Latin name to one slug, so
  the second such vault (or folder) was refused as "remote path overlaps".

- `packages/ipc`'s `ControlSocketTarget` is a discriminated union (`{kind:'unix',...} |
  {kind:'tcp',...}`) — always branch on `.kind`, never assume `.path` exists.
- `EncryptedFileStore.unlock()` throws on a missing file **by default** (no silent
  empty-keystore fallback) — pass `createIfMissing: true` only for explicit first-run bootstrap.
- `ControlServer` requires a bearer token in its constructor the moment ANY `kind:'tcp'` target is
  present (primary or `additionalTargets`) — but the token is never required for Unix-socket
  requests, even when one is configured (transport-aware `authorized()`).
- rclone treats an env-injected crypt password (`RCLONE_CONFIG_<REMOTE>_PASSWORD`) as
  **already-obscured** — must hold the `rclone obscure` form, not the raw passphrase. Use
  `rclone/obscure.ts`'s `obscure()`, **never** `execFile('rclone', ['obscure', pass])` — argv is
  world-readable via `/proc/<pid>/cmdline`.
- `rclone config create <name> crypt ... ` does **NOT** interactively prompt for `password`/
  `password2` — pass them explicitly as `password=$(rclone obscure "...")`, or the remote silently
  has no password set (`Failed to create file system: password not set in config file`).
- **rc silently ignores unknown `sync/bisync` parameters** (verified live). A typo in
  `conflictResolve` does not error — it just runs bisync with rclone's defaults, quietly losing the
  ADR-0005 guarantee. Always build params through `RcBisyncParams` in `rclone/types.ts`.
- **`job/status` reports a *failed job* as HTTP 200 with a populated `error` field.** That is not
  an rc-call failure. `RcClient.call()` only throws on the real rc error envelope
  (`{error, path, status>=400}`) — don't "fix" it to throw on any `error` key.
- `config/listremotes` **lower-cases** env-defined remote names (`RCLONE_CONFIG_VAULTX_*` →
  `vaultx`), which is why `env.ts` restricts remote names to `[a-z0-9_]`. Vault UUIDs must go
  through `remoteNameForVault()`.
- rclone reads `RCLONE_CONFIG_*` **once, at exec** — unlocking or locking a vault requires
  `RcloneDaemon.restartWithEnv()`, and rc job ids restart at 1 on every launch (`executeId` is what
  distinguishes one instance's jobs from the next's).
- **A `401` from the bridge means "wrong basic-auth password", NOT "logged out".** With no Scramble
  session `scramble-cli webdav` refuses to start at all: it prints `Not logged in. Use
  "scramble-cli login" first.` and exits. Both are non-restartable — see `verdictForProbe()`.
- `scramble-cli webdav` has **no password flag**; it reads `SCRAMBLE_WEBDAV_PASSWORD` (which beats
  the password stored by `webdav-password set`). That env var is the only way to give it a
  `SecretStore`-held password without touching argv or disk.
- `BridgeSupervisor`'s `healthCheckGraceMs` **must exceed the bridge's startup time**, or the
  health check kills the child before it can print why it refused to run and a clean `logged-out`
  diagnosis degrades into an endless `unreachable` restart cycle.
- `rclone obscure`/`rclone reveal` take the value as **argv**, so a base64url value beginning with
  `-` (≈1 in 64) is parsed as a flag — pass `--` first. One more reason `obscure()` is in-process.
- **`--max-transfer` on a `bisync` DESTROYS THE BASELINE — it is not a pause.** Verified live
  2026-07-27 (rclone v1.74.4, local↔local, no quota spent): the cutoff is raised as a *critical*
  error → `Bisync aborted. Must run --resync to recover.` (exit 7). Byte-budgeted quota staging is
  therefore **backup-mode only**; `buildBisyncArgs` refuses the flag on the finished argv, not just
  on its inputs. On a backup pair use `--cutoff-mode soft` — `hard` was measured to *delete* the
  in-flight file (`Removing partially written file on error`). Soft finishes that file, so the real
  total **overshoots the budget by up to one file**; the 80 % planning ceiling absorbs it.
- **A budgeted stop looks exactly like a failure.** rclone exits **8** and prints
  `Failed to copy with 2 errors: last error was: max transfer limit reached as set by
  --max-transfer`, with `errors: 2` in the stats. `logParse.ts` classifies it as
  `transfer-budget-reached` *before* both the quota check and the generic `Failed to …` fallback,
  and `classifyOutcome` settles it `ok: true` — otherwise a pair that paced itself exactly as
  instructed gets backed off and eventually parked.
- **A quota 403 is a clock, not a fault.** `Scheduler` gives `quota-exceeded` its own path: pause
  until `UploadLedger.nextResetAt()`, and do **not** touch `consecutiveFailures`. Treating it as an
  ordinary failure parked the pair ~4 h in (backoff tops out hourly, give-up at 8) while the quota
  does not move for 24 h — so it was *guaranteed* to still be parked when the quota reopened.
  `quotaPausedUntil()` is deliberately not `isParked()`: nothing is wrong and nobody must act.
- **A timing-out bridge probe usually means "busy", not "dead".** The `PROPFIND` health probe
  competes with transfers for the single core ADR-0011 is about, so it times out under load —
  observed live at 8.6 MiB/s with the dashboard reading "bridge unreachable". `BridgeProbe` has a
  distinct `timeout` kind, and `verdictForProbe(probe, transferring)` maps it to condition
  `saturated` (healthy, never restarted) **only** while a job is running; a *connection refusal*
  still restarts in every case. Without this, two consecutive probes (`unhealthyThreshold` 2)
  restart a working bridge mid-sync and discard the quota it already spent.
  **But the excuse is bounded** (`maxConsecutiveSaturatedProbes`, default 20): `isTransferring`
  answers "is a job running", not "are bytes moving", and a bridge that is *wedged but still
  listening* leaves rclone hanging forever — so the job never ends, every probe times out, and an
  unbounded allowance would make the one condition a restart fixes the one condition never
  restarted. `daemon.ts`'s `#assertSyncable` accepts `saturated` for the same reason `status()`
  reports it healthy: refusing there rejects a manual sync on a dashboard that says all is well.
- **Scramble's OWN API being down is not a bridge fault, and a restart cannot cure it.** The bridge
  swallows vendor errors and answers an empty-body HTTP 500, so an outage and a wedged bridge look
  identical — on 2026-10-21 `api.scramble.cloud` served a bare nginx 503 for ~4.5 h and the supervisor
  restarted a healthy bridge every ~45 s (dropping live uploads), the tray read "Attention needed ·
  HTTP 500:", and the scheduler counted every failed run until folders were PARKED. Hence
  `BridgeSupervisor`'s `upstreamProbe` (daemon enables `createUpstreamProbe()`; OFF by default in
  core so tests with a fake `fetchImpl` never touch the network): consulted **only** when the
  bridge's own probe is `server-error`/`unexpected`, one unauthenticated GET to `api.scramble.cloud`.
  5xx there ⇒ condition `upstream-down` (no restart, `bridgeRestartWorthwhile` false, clears on the
  first `ok` probe); anything inconclusive (DNS, TLS, timeout) is `unknown` and keeps the old path —
  "can't reach Scramble" from THIS machine is never read as "Scramble is down". `Scheduler`'s
  `upstreamDown` makes it a clock like the quota wall: launch nothing, re-arm ~60 s later, never
  touch `consecutiveFailures`. Three rules that only make sense together: (1) the verdict is dropped
  if the child stopped, died, or was respawned (`isRunning`/`pid`) while the probe was in flight — a
  late `down` must not repaint a dead bridge as an outage; (2) the excuse is bounded: a non-`down`
  answer while `upstream-down` is tolerated only `serverErrorRestartThreshold` times, then the
  ordinary degraded/restart path resumes; (3) the daemon's `bridgeUnavailableMessage()` and the
  clients match the prefix "Scramble Cloud is not answering" — change the wording in one place and
  the amber/calm rendering silently reverts to red. Tray (`apps/desktop/electron/main.ts`): state
  `upstream-down` is shown only for a Scramble vault's failed frame while the daemon says the outage
  is on (`scrambleVaultIds`; a direct SFTP target failing is still a real error), is re-derived from
  a one-off `status` request after every reconnect (`bridge.status` is not replayed on subscribe), and
  never hides a pending decision. Official second signal, not used in code:
  `scramble.hyperping.app`. **Unit-tested only** — the live outage path has not been seen.
- **A per-file `FileSizeLimitExceeded` is NOT the daily quota**, even though both arrive as a 403
  from the same bridge. It gets its own `file-too-large` signal and `SyncFailureKind` and takes the
  ordinary back-off-then-park path — waiting does not shrink a file, so the quota's pause-and-never-
  park handling would retry an impossible upload once a day forever without telling anyone.
- **The Scramble bridge cannot store a filename with a non-BMP character (emoji, 𝙢𝙖𝙩𝙝 letters),
  and no rclone `encoding=` token covers it.** The upload is accepted and then `Failed to copy:
  object not found` — retried 3× per run, every run, re-sending the same bytes each time: measured
  2026-09-22 at 181 MiB per attempt for two files, ~1.3 GB of the day's allowance in 2.5 h, plus a
  "sync job failed" notification per run. `WEBDAV_UNSYNCABLE_NAME_EXCLUDES` (`rclone/env.ts`) keeps
  them off the cloud copy via `SyncTarget.excludes` — set ONLY on the Scramble target, never the
  SFTP one, which stores such names fine and is where those files must keep going (they are also in
  the restic restore points, whose object names never reach WebDAV). Two facts that cost a spike:
  rclone anchors a `{{regex}}` filter as `(^|/)(…)$` — a whole segment — so it needs `.*` on both
  sides, and a `/**` twin to become a *directory* rule (else `--create-empty-src-dirs` still MKCOLs
  the astral-named folder). `--name-transform command=` was tried first and rejected: it takes a
  bare program path (no args — `command=node x.mjs` never ran) and spawns once per path segment.

- **A machine backup's brake is Scramble's OWN daily figure, and no figure means no run.** restic
  uploads through its own rclone child and never touches `UploadLedger`, and `--json` reports
  `data_added_packed` only in the FINAL summary — so nothing local can stop a run mid-flight. The
  daemon polls `#uploadStatus()` (source `'account'`) every 60 s and stops restic at
  `cap - used - reserved <= reserveBytes`; when the source degrades to `device-estimate` the run is
  **refused** (`hold: quota-unreadable`) rather than run unbraked into the non-retryable 403. The
  stop line is **recomputed every fresh tick** (`brakeLineFor` via `decideBrakeTick`'s `policy`),
  because two things move it under a run in flight: the machine's **burst window**
  (`burstWindowMinutes` before the reset — measured 00:00 UTC — the line drops from
  reserve/budget to `burstReserveBytes`, and a waiting machine is due again when it opens:
  `quotaResumeAt`), and the reset itself (the run carries on as the new window's run). The
  budget works off the **cap**, never `remainingBytes` — that field is the 80 % planning ceiling, and
  this feature was deliberately set at ~97 % (vault spec §0).
- **That figure carries its own age, and every excuse built on it is bounded.** Three rules that only
  make sense together: (1) a failed `scramble-cli info` **keeps** the numbers but never re-stamps
  `AccountInfo.observedAt`, so `#uploadStatus()` degrades `source` to `device-estimate` past
  `ACCOUNT_FIGURE_MAX_AGE_MS` instead of quoting an hours-old number as the account's own; (2)
  mid-run, `decideBrakeTick` counts a tick as readable only when `observedAt` actually **moved**, and
  stops the run after `unreadableTickLimit(lastRemaining)` such ticks — 10 with room to spare, 3
  close to the 2 GiB hard floor (sized so blind uploading at the bridge's peak cannot reach the
  floor). It was a flat 3 until 2026-11-13: `scramble-cli info` stalls now and then (`Error:
  TIMEOUT_ERROR` after the CLI's own 120 s, next call fine), three in a row happen in every
  multi-hour walk, and stopping is NOT free for a seed — no parent snapshot, so each restart
  re-reads everything already stored (NAS root: a week without a restore point). A tick that
  **throws** is counted as unreadable too (`#pollQuotaBrake`
  wraps `#brakeTick`): `setInterval` keeps firing, so an uncounted exception would poll for ever,
  stop nothing, and never reach the ceiling that exists to stop it; (3) `dailyBudgetBytes` is per
  quota **window**, so the counter carries what a machine already spent into the next run's
  `decideQuotaBrake` — without it a night braked at the budget and resumed 5 min later (a restart
  drops the pause, a manual "Back up now" never had one) spent it twice. It lives in **two** places
  on purpose and is always read through `currentWindowSpend`: `MachineRunState.windowSpend` is the
  live copy, `MachineBackup.windowSpend` the persisted one written on `recordRun`'s own settings
  write — a fresh daemon's map is empty, and a restart is exactly what a braked seed lives through.
  `reserveBytes`/`dailyBudgetBytes` have floors (`MIN_RESERVE_BYTES`/`MIN_DAILY_BUDGET_BYTES`)
  enforced at the control API, in core, **and** at load: a below-floor reserve cannot be enforced by
  a brake that samples once a minute.
- **Stopping a machine backup is free, and it is the pause mechanism.** An interrupted `restic
  backup` commits no snapshot but keeps and indexes every pack it uploaded, so the next run re-walks
  and sends only what is new. Hence: `enabled: false` stops the run in flight, the quota brake stops
  it nightly, and none of them is a failure. The corollary is the hard one — **no snapshot exists
  until a run COMPLETES**, so `MachineBackupStatus.protection` is `firstSnapshotAt`-based and never a
  byte percentage. `seed` is the estimate, labelled as one.
- **…but stopping is NOT free for a seed, so the quota brake SUSPENDS (ADR-0019, 2026-11-15).** No
  snapshot = no parent = the next run re-reads everything stored (125 GB ≈ 7.7 h over sshfs; the
  1.69 TB NAS never finished). On POSIX `#brakeRun` freezes restic (`SIGSTOP`, `RESTIC_CAN_SUSPEND`)
  and `#resumeTick` wakes it when `decideResume` — the START GATE under another name — says a new
  run could start (reset, burst window, ≥ `MIN_RESUME_SPENDABLE_BYTES`). Rules that only make sense
  together: a suspended run keeps its `#machineRuns` entry but is absent from
  `#machineBackupActive()` (other machines and restores take their turn; it is never woken while
  one runs); it is charged to the window counter AT suspension and gets a fresh `BrakeWindow` when
  woken (another machine's uploads meanwhile are not its spending; `chargedInParts` keeps restic's
  whole-run summary from being charged twice); on the wire it is exactly a stopped braked run
  (`hold: waiting-for-quota`, a terminal `stopped` frame, later frames dropped) so no client learns
  a new state; `stop()` sends `SIGCONT` before `SIGINT` or restic would sit out the grace and be
  killed with its lock; bounded by `MAX_SUSPEND_MS` (36 h), then a real stop. Windows cannot
  suspend and stops as before. A daemon restart or reboot still ends the run.
- **The daemon computes a hold's `choices`; a client renders exactly that list.** `decideQuotaPlan`
  re-runs `#choicesFor` before acting, so what is advertised and what is enforced are one function
  call and cannot drift. A CLI hard-coding `--choice daily` against a two-way pair gets
  `unsupported`, not a staged bisync. Never add a decision path that skips it.
- **A refusal must be a durable fact, not a progress frame.** `FolderPairStatus.progress` comes from
  `engine.jobFor()`, which returns only running-or-queued jobs — a settled job is `undefined`, and
  the renderer's progress map is wiped on reconnect. That is why the refusal lives in
  `FolderPairStatus.hold` and in `QuotaHoldStore` on disk: reopen the window, or restart the daemon,
  and it is still there. Rediscovering it costs a full two-sided `--dry-run` listing over the
  single-core bridge.
- **`Scheduler.markAwaitingDecision` CREATES state if the pair has none.** `Daemon.syncNow` calls
  `engine.run` directly, bypassing `Scheduler.#launch` — the only other writer of that flag. Without
  the create, a manual "Sync now" refusal recorded nothing at exactly the moment a human is at the
  screen waiting to be asked. The skip it sets is bounded by `recheckAt` for the opposite reason: a
  user who deletes 60 GB so the folder now fits would otherwise never be found out about, because
  the estimate that would notice is the very thing being skipped.
- **`UploadLedger` reservations exist because `headroom()` is asked at spawn but the ledger only
  moves at finish.** With `maxConcurrentJobs: 2` two pairs were each told the whole budget was free
  and together spent twice it. `daysNeeded` deliberately ignores reservations — a folder bigger than
  a day's allowance needs N days regardless of what else is running.
- **`classifyOutcome` checks `needsResync` BEFORE `quotaExceeded`.** One run can produce both (a
  mid-run bisync abort is a critical error), and the quota branch neither parks nor sets
  `needsResync` — so if it won, the pair would wake up tomorrow, fail identically, and never surface
  that a resync is owed.
- **`--max-delete` means different things to `bisync` and `sync`.** For `rclone bisync` it is a
  **percentage** of the side's file count (default 50, verified: `>50%`, `>25%`); for `rclone sync`
  it is a **file count**. `buildBisyncArgs`/`buildBackupArgs` take differently-named options for
  exactly this reason.
- **`--check-access` cannot be combined with `--resync`.** On a vault that has never held the pair,
  the `RCLONE_TEST` marker does not exist remotely yet and check-access aborts (exit 7) before the
  resync can seed it. The engine seeds the marker locally, resyncs without check-access, and uses it
  on every later run. An exclude pattern matching the marker is refused at argv-build time.
- **bisync will not create Path2.** A first resync into a not-yet-existing vault subpath aborts with
  `directory not found`, so `SyncEngine` runs an idempotent `rclone mkdir` first.
- **`--backup-dir` must not overlap the destination** (`destination and parameter to --backup-dir
  mustn't overlap`, exit 7). The trash lives at `<vault>:_trash/<date>/<subpath>`, which means a
  backup-mode pair mapped to the **vault root** is impossible — `buildBackupArgs` rejects it with a
  clear message rather than letting rclone fail cryptically.
- **rclone appends "Run with --force if desired." to every safety abort.** Never pass that through
  to a user-facing message (`stripForceAdvice` removes it) — `--force` disables the guard entirely
  rather than raising it, which ADR-0005 forbids. The verbatim line stays in `SyncJobResult.logTail`.
- **`scramble-cli login` has no password flag and no password env var** — it *prompts*. Without a
  TTY it falls back to `readline` and reads **one line of stdin per prompt** (verified in the 0.0.13
  bundle), which is the only way a headless daemon can log in without putting the password in argv.
  A 2FA-enabled account then prompts again, so `session.ts` keeps the child alive between
  `login` and `login.verify` rather than re-running the command.
- **A failed daemon start must stop what it already started.** The bridge and rclone come up
  *before* the control server binds, so an unbindable socket used to leave both running with no
  parent (observed live, 2026-07-22). `Daemon.start()` now calls `stop()` on any boot failure, and
  `index.ts` exits explicitly rather than letting a stray handle keep the process alive.
- **A Unix socket path is capped at ~108 bytes** and Node reports the overflow as a bare
  `listen EINVAL` naming neither the limit nor the length. `--socket` is length-checked up front for
  that reason (hit for real while smoke-testing from a deep temp directory).
- **systemd *user* units: seccomp hardening applies, mount-namespace hardening silently does not.**
  Verified on a reference Linux install (systemd 259): `RestrictAddressFamilies=` really blocked `AF_INET`, while
  `PrivateTmp=`/`ProtectProc=`/`ProtectSystem=` were accepted and had no effect at all. The unit in
  `packages/daemon/systemd/` therefore lists only the former and documents why each of the latter is
  absent — `ProtectHome=read-only` in particular is *wrong* for a daemon whose job is writing the
  user's synced folders.
- **A systemd user manager's PATH never includes nvm.** Both `node` and `scramble-cli` (an npm
  global of that node) are invisible to `ExecStart=/usr/bin/env node …`, which fails as a bare
  203/EXEC. `systemd/launch.sh` resolves node explicitly and prepends its bin dir to PATH.

- **restic emits NO progress at all off a terminal unless `RESTIC_PROGRESS_FPS` is set** (verified
  0.19.1): `--json` yields exactly one line, the final summary, and a GUI sits at 0 % for hours.
  `buildResticEnv` always sets it. Three more from the same session: **exit 3 means the snapshot WAS
  created** (some files unreadable — the ordinary non-elevated Windows outcome, never a failure);
  **`--use-fs-snapshot` unelevated is FATAL, not a warning**, so elevation is decided before spawning
  (`windowsRunsElevated`, via `fltmc`) and a VSS-less run is tagged `no-vss`; and **a hard kill
  leaves the repository lock behind** (next run → exit 11), which is why the stop grace is 30 s and
  why `#settleMachineRun` runs `restic unlock` — never `--remove-all`, which would remove a live
  writer's lock too.
- **`restic` is not necessarily on a service manager's PATH.** Set `resticPath` in `device.json` (or
  `$SCRAMBLESYNC_RESTIC_PATH`) — same trap `systemd/launch.sh` exists for with node/scramble-cli.
  The repository passphrase lives at `<configRoot>/restic-password.env` and is passed as
  `RESTIC_PASSWORD_FILE`; **no code in this repo ever reads it**, and a missing file is checked with
  `stat` up front because restic reports it as exit 12, whose message says "wrong passphrase".
- **A machine run must SEND the frame that says it settled.** `ResticRunner` only ever emits
  `scanning`/`uploading`, so without `Daemon.#settleProgress` the last `uploading` frame is the newest
  word a client ever hears and the machine renders as backing up for ever. That one method both
  clears `#machineProgress` and emits the terminal frame, and the renderer **deletes** a settled
  frame from `backupProgress` rather than storing it — same rule as `engine.jobFor()` returning
  `undefined` for a settled job. Everything that outlives a run (`lastRun`, `hold`, `protection`) is
  read from `status`, never from that map: it is wiped on every reconnect.
- **A quota-braked run prints NO summary, so `data_added_packed` never arrives.** Every night of a
  paced seed is an interrupted run, which is why `MachineSeedProgress.uploadedBytes` sat at 0 B for a
  fortnight while ~200 GB was already stored. The seed reading is therefore `capturedBytes` — restic's
  own `bytes_done` high-water mark, persisted through `MachineBackupRun.processedBytes` (which falls
  back to the last progress frame). Everything walked before a stop **is** in the repository, and it
  is source bytes, i.e. the same unit as `estimatedTotalBytes`; `uploadedBytes` against a source total
  is a ratio of two different units that could not reach 100 % even when the seed finished. Show it as
  "captured", never "uploaded". Two more traps in the same function: a *stopped* run's `processedBytes`
  is the prefix it reached and must never be used as the machine's size, and the scan total is the
  LARGEST seen rather than the newest (restic discovers the tree as it walks, so `total_bytes` climbs
  from near zero every run).
- **A drive-letter mount created by a background service/Task Scheduler never attaches to the
  interactive desktop** (Windows, verified). rclone `mount ... X:` from a non-interactive token makes
  the WinFsp share (`\\server\X` in `net use`) but Explorer sees no `X:`, exit 0, no error — a
  logon-token boundary. The daemon-owned mount plan (ROADMAP task 11) hits this: run the mount in the
  user's interactive session (tray app / Startup launcher), not a service.
- **The patched vendor bundle must NEVER be committed to git** (patched or stock). It IS the E2E
  crypto client; patch the user's own installed artefact in place, fail closed on an unrecognised
  build (structural anchor, not a whole-file digest — the obfuscator reseeds identifiers per build).
  `BridgeSupervisor`'s `binary` hook spawns an executable, so running a `.js` bundle needs a
  `node <bundle>` wrapper. See `SECURITY.md` + vault ADR-0011.
