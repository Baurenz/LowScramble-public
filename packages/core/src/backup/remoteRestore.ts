/**
 * Restore a whole machine onto a disk on ANOTHER machine — "restore cloudserver from my laptop".
 *
 * This module is the PLAN: pure functions that turn a validated request into an ordered list of
 * shell steps to run, as root, on the machine being restored (the *target*, normally booted into a
 * rescue/live system). Nothing here opens a connection or touches a disk; the CLI executes the
 * steps, so the rules that make this safe are testable without one.
 *
 * ## How the target reaches the repository without holding any Scramble login
 *
 * The restore point lives in the user's Scramble Cloud, reachable only through the WebDAV bridge of
 * a daemon that is signed in (2FA and all). A rescue system has no login and must not get one. So
 * the operator's own bridge is forwarded to the target over the SSH connection that is already
 * there (`ssh -R`), and `restic` on the target reads the repository through that. The target ends up
 * holding: the loopback WebDAV password (obscured, RAM only), and the repository passphrase
 * (RAM only). Both live in `/dev/shm`, which is gone at the next boot, and are deleted as soon as the
 * file restore finishes.
 *
 * ## The order, and why
 *
 * 1. **preflight** — refuses a target that is mounted (i.e. the installed system is running, not a
 *    rescue one), is not x86_64 Linux, or has too little RAM-disk for the layout capture.
 * 2. **tools** — `restic` and `rclone` if missing, from pinned URLs and verified against pinned
 *    SHA-256 digests (checked against the vendors' own SUMS files 2026-10-12). A mismatch aborts.
 * 3. **snapshot** — resolves `latest` (or verifies an id) to ONE file-tree snapshot, never an image.
 * 4. **layout** — pulls `system-layout/` (the byte-exact boot structures + `restore-disk.sh`) out of
 *    that snapshot. Taken from the snapshot, not from this machine, so it is always the same age as
 *    the files it describes.
 * 5. **rebuild** — runs the snapshot's own `restore-disk.sh`: the ONLY destructive step, behind its
 *    own `--yes-erase <exact disk>` guard. Partition table, GUIDs, boot code, boot partitions and
 *    filesystem UUIDs come back exactly.
 * 6. **files** — `restic restore` of the tree onto the mounted disk.
 * 7. **finish** — recreates the mount points the backup deliberately leaves out (`/proc`, `/sys`,
 *    `/dev`, `/run`, `/tmp`, …) — a Linux root without them does not boot — deletes the secrets,
 *    flushes and unmounts everything.
 * 8. **reboot** (optional) — into the restored disk.
 *
 * Every value that reaches a script passes a strict shape check first and is then only ever placed
 * inside quotes; a value that does not match throws rather than being escaped, because these scripts
 * run as root.
 */

import { MACHINE_BACKUP_REPO_ROOT } from './types.js';
import { resticRepositorySpec } from './ResticRunner.js';
import { baseRemoteEnv } from '../transport/RcloneRemotes.js';

/** RAM-backed scratch space on the target. Gone at reboot; holds the only copies of the secrets. */
export const RESTORE_WORK_DIR = '/dev/shm/lsrestore';
/** Where the restored disk is mounted on the target while files are restored into it. */
export const RESTORE_MOUNT_DIR = '/mnt/restore';
/** Name of the rclone remote the env file defines (matches the daemon's own default). */
export const RESTORE_REMOTE_NAME = 'scramble';

/** Pinned, vendor-verified tool downloads. Bumping one means re-checking the vendor's SUMS file. */
export const RESTIC_RELEASE = {
  version: '0.18.1',
  url: 'https://github.com/restic/restic/releases/download/v0.18.1/restic_0.18.1_linux_amd64.bz2',
  sha256: '680838f19d67151adba227e1570cdd8af12c19cf1735783ed1ba928bc41f363d',
} as const;
export const RCLONE_RELEASE = {
  version: '1.74.4',
  url: 'https://downloads.rclone.org/v1.74.4/rclone-v1.74.4-linux-amd64.zip',
  sha256: 'fe435e0c36228e7c2f116a8701f01127bb1f694005fc11d1f27186c8bca4115d',
} as const;

/** Least free RAM-disk the layout capture (≈1.1 GiB of boot partitions) needs, with headroom. */
export const MIN_SHM_BYTES = 2 * 1024 ** 3;

export class RemoteRestoreError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'RemoteRestoreError';
    this.field = field;
  }
}

export interface RemoteRestoreInput {
  /** `machine-backups/<name>` — the machine's restic repository inside Scramble Cloud. */
  repoPath: string;
  /** `latest`, or a hex snapshot id (8–64 chars). */
  snapshot: string;
  /** The WHOLE disk on the target to rebuild and ERASE, e.g. `/dev/sda`. */
  targetDisk: string;
  /** Which captured disk (`sda`) the target disk replaces; auto-detected when the capture has one. */
  sourceDisk?: string;
  /** Port on the target's loopback that the forwarded bridge answers on. */
  tunnelPort: number;
  /** Basic-auth user and the OBSCURED (not raw) bridge password. */
  bridgeUser: string;
  obscuredBridgePassword: string;
  /** The repository passphrase. Secret: only ever written to the target's RAM disk. */
  passphrase: string;
  /** Restrict the FILE restore to these paths (a rehearsal aid). The disk rebuild is never restricted. */
  includes?: readonly string[];
  /** Reboot into the restored disk at the end. */
  reboot: boolean;
}

export type RestoreStep =
  | { id: string; title: string; kind: 'script'; script: string; destructive: boolean }
  | { id: string; title: string; kind: 'upload'; path: string; content: string; secret: boolean };

const SAFE_VALUE = /^[A-Za-z0-9_.:\/=@,+ -]*$/;

function need(field: string, value: string, re: RegExp, what: string): string {
  if (!re.test(value)) throw new RemoteRestoreError(field, `${field} ${JSON.stringify(value)} is not ${what}.`);
  return value;
}

/** Validate every field; returns the same input so a caller can chain. Throws {@link RemoteRestoreError}. */
export function validateRestoreInput(input: RemoteRestoreInput): RemoteRestoreInput {
  const repo = input.repoPath;
  if (
    !repo.startsWith(`${MACHINE_BACKUP_REPO_ROOT}/`) ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(repo.slice(MACHINE_BACKUP_REPO_ROOT.length + 1))
  ) {
    throw new RemoteRestoreError(
      'repoPath',
      `repoPath ${JSON.stringify(repo)} must be ${MACHINE_BACKUP_REPO_ROOT}/<name> with a plain lower-case name.`,
    );
  }
  if (input.snapshot !== 'latest') need('snapshot', input.snapshot, /^[0-9a-f]{8,64}$/, '"latest" or a hex snapshot id');
  need('targetDisk', input.targetDisk, /^\/dev\/[A-Za-z0-9_.-]{1,64}$/, 'a whole-disk path like /dev/sda');
  if (input.sourceDisk !== undefined) need('sourceDisk', input.sourceDisk, /^[A-Za-z0-9_.-]{1,64}$/, 'a disk name like sda');
  if (!Number.isInteger(input.tunnelPort) || input.tunnelPort < 1024 || input.tunnelPort > 65535) {
    throw new RemoteRestoreError('tunnelPort', 'tunnelPort must be an unprivileged TCP port (1024–65535).');
  }
  need('bridgeUser', input.bridgeUser, /^[A-Za-z0-9_.-]{1,64}$/, 'a plain user name');
  need('obscuredBridgePassword', input.obscuredBridgePassword, /^[A-Za-z0-9_-]{8,512}$/, 'an obscured (base64url) password');
  if (input.passphrase.length < 8 || /[\r\n\0]/.test(input.passphrase)) {
    throw new RemoteRestoreError('passphrase', 'passphrase must be at least 8 characters on a single line.');
  }
  for (const inc of input.includes ?? []) {
    need('includes', inc, /^\/[A-Za-z0-9_.\/*-]{1,200}$/, 'an absolute path pattern');
    if (inc.split('/').includes('..')) throw new RemoteRestoreError('includes', 'includes must not contain "..".');
  }
  return input;
}

/** The env file the target sources: the rclone remote that reaches the forwarded bridge + restic's repo. */
export function targetEnvFile(input: RemoteRestoreInput): string {
  const remote = baseRemoteEnv(RESTORE_REMOTE_NAME, {
    url: `http://127.0.0.1:${String(input.tunnelPort)}/`,
    user: input.bridgeUser,
    obscuredPass: input.obscuredBridgePassword,
    vendor: 'other',
  });
  const pairs: Record<string, string> = {
    ...remote,
    RESTIC_REPOSITORY: resticRepositorySpec(RESTORE_REMOTE_NAME, input.repoPath),
    RESTIC_PASSWORD_FILE: `${RESTORE_WORK_DIR}/pass`,
    RESTIC_PROGRESS_FPS: '0.2',
  };
  const lines: string[] = [];
  for (const [k, v] of Object.entries(pairs)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(k)) throw new RemoteRestoreError('env', `refusing env key ${JSON.stringify(k)}`);
    if (!SAFE_VALUE.test(v)) throw new RemoteRestoreError('env', `refusing an unsafe value for ${k}`);
    lines.push(`${k}='${v}'`);
  }
  return `${lines.join('\n')}\n`;
}

const PRELUDE = ['set -euo pipefail', `W=${RESTORE_WORK_DIR}`, 'export PATH="$W/bin:$PATH"', 'die() { echo "restore: $*" >&2; exit 1; }'];
const LOAD_ENV = ['set -a; . "$W/env"; set +a'];

function preflightScript(disk: string): string {
  return [
    ...PRELUDE,
    '[ "$(id -u)" = 0 ] || die "must run as root"',
    '[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || die "target must be x86_64 Linux (rescue system)"',
    `[ -b "${disk}" ] || die "${disk} is not a block device on the target"`,
    `case "$(lsblk -dno TYPE "${disk}")" in disk|loop) ;; *) die "${disk} is not a whole disk";; esac`,
    `if lsblk -nro MOUNTPOINT "${disk}" | grep -q .; then die "${disk} is mounted — you are running the INSTALLED system; boot the rescue system first"; fi`,
    `echo "target disk:"; lsblk -o NAME,SIZE,MODEL,TYPE,FSTYPE,LABEL "${disk}"`,
    '[ "$(df --output=avail -B1 /dev/shm | tail -1)" -ge ' + String(MIN_SHM_BYTES) + ' ] || die "less than 2 GiB free in /dev/shm"',
    'command -v curl >/dev/null || command -v wget >/dev/null || die "need curl or wget on the target"',
    'command -v python3 >/dev/null || die "need python3 on the target"',
    'echo "preflight ok"',
  ].join('\n');
}

function toolsScript(): string {
  const fetch = (name: string, url: string, sha: string, extract: string[]): string[] => [
    `if ! command -v ${name} >/dev/null; then`,
    `  echo "installing ${name} (pinned, checksum-verified)"`,
    `  if command -v curl >/dev/null; then curl -fsSL -o "$W/${name}.dl" "${url}"; else wget -q -O "$W/${name}.dl" "${url}"; fi`,
    `  echo "${sha}  $W/${name}.dl" | sha256sum -c - || die "${name} download failed its checksum"`,
    ...extract.map((l) => `  ${l}`),
    `  chmod 700 "$W/bin/${name}"`,
    'fi',
  ];
  return [
    ...PRELUDE,
    'mkdir -p "$W/bin"',
    ...fetch('restic', RESTIC_RELEASE.url, RESTIC_RELEASE.sha256, [
      '(bunzip2 -c "$W/restic.dl" 2>/dev/null || python3 -c \'import bz2,sys;sys.stdout.buffer.write(bz2.decompress(open(sys.argv[1],"rb").read()))\' "$W/restic.dl") > "$W/bin/restic"',
    ]),
    ...fetch('rclone', RCLONE_RELEASE.url, RCLONE_RELEASE.sha256, [
      'python3 -c \'import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);n=[i for i in z.namelist() if i.endswith("/rclone")][0];sys.stdout.buffer.write(z.read(n))\' "$W/rclone.dl" > "$W/bin/rclone"',
    ]),
    'restic version; rclone version | head -1',
  ].join('\n');
}

const PICK_PY = [
  'import sys, json',
  'want = sys.argv[1]',
  'snaps = [s for s in json.load(sys.stdin) if "image" not in (s.get("tags") or [])]',
  'if want != "latest":',
  '    snaps = [s for s in snaps if s["id"].startswith(want)]',
  '    if len(snaps) != 1:',
  '        sys.exit("snapshot %s matches %d file-tree snapshots, need exactly 1" % (want, len(snaps)))',
  'if not snaps:',
  '    sys.exit("no file-tree snapshot found in this repository")',
  'snaps.sort(key=lambda s: s["time"])',
  'print(snaps[-1]["id"], snaps[-1]["time"])',
].join('\n');

const FIND_PY = [
  'import sys, json',
  'hits = []',
  'for block in json.load(sys.stdin):',
  '    for m in block.get("matches", []):',
  '        p = m.get("path", "")',
  '        if p.endswith("/system-layout/restore-disk.sh"):',
  '            hits.append(p)',
  'if len(hits) != 1:',
  '    sys.exit("expected exactly one system-layout/restore-disk.sh in the snapshot, found %d" % len(hits))',
  'print(hits[0].rsplit("/", 1)[0])',
].join('\n');

function snapshotScript(snapshot: string): string {
  return [
    ...PRELUDE,
    ...LOAD_ENV,
    `cat > "$W/pick.py" <<'PY'\n${PICK_PY}\nPY`,
    `read -r SNAP SNAPTIME < <(restic snapshots --json | python3 "$W/pick.py" "${snapshot}") || true`,
    '[ -n "$SNAP" ] || die "could not resolve a snapshot"',
    'echo "$SNAP" > "$W/snap"',
    'echo "restore point: $SNAP  taken $SNAPTIME"',
  ].join('\n');
}

function layoutScript(): string {
  return [
    ...PRELUDE,
    ...LOAD_ENV,
    'SNAP="$(cat "$W/snap")"',
    `cat > "$W/find.py" <<'PY'\n${FIND_PY}\nPY`,
    'LAYOUT_SRC="$(restic find -s "$SNAP" --json restore-disk.sh | python3 "$W/find.py")"',
    'rm -rf "$W/layout"; mkdir -p "$W/layout"',
    'restic restore "$SNAP" --target "$W/layout" --include "$LAYOUT_SRC"',
    'echo "$W/layout$LAYOUT_SRC" > "$W/layout.path"',
    'LAYOUT="$(cat "$W/layout.path")"',
    '[ -f "$LAYOUT/restore-disk.sh" ] && [ -f "$LAYOUT/raw/MANIFEST.json" ] || die "the snapshot has no boot-structure capture (older restore point) — use the file-only restore"',
    'echo "boot structures: $(ls "$LAYOUT/raw" | wc -l) files"',
  ].join('\n');
}

function rebuildScript(targetDisk: string, sourceDisk: string | undefined): string {
  return [
    ...PRELUDE,
    ...LOAD_ENV,
    'LAYOUT="$(cat "$W/layout.path")"',
    sourceDisk !== undefined
      ? `SRC="${sourceDisk}"`
      : 'SRC="$(python3 -c \'import json,sys;d=json.load(open(sys.argv[1]))["disks"];sys.exit("the capture holds %d disks; pass the one to restore" % len(d)) if len(d)!=1 else print(d[0]["name"])\' "$LAYOUT/raw/MANIFEST.json")"',
    'echo "rebuilding ${SRC} onto ' + targetDisk + '"',
    `bash "$LAYOUT/restore-disk.sh" "$SRC" "${targetDisk}" --yes-erase "${targetDisk}" --mount-at ${RESTORE_MOUNT_DIR}`,
  ].join('\n');
}

function filesScript(includes: readonly string[]): string {
  const inc = includes.map((i) => ` --include '${i}'`).join('');
  return [
    ...PRELUDE,
    ...LOAD_ENV,
    'SNAP="$(cat "$W/snap")"',
    `mountpoint -q ${RESTORE_MOUNT_DIR} || die "${RESTORE_MOUNT_DIR} is not mounted — the rebuild step did not finish"`,
    `restic restore "$SNAP" --target ${RESTORE_MOUNT_DIR}${inc}`,
    ...(includes.length === 0
      ? [`[ -f ${RESTORE_MOUNT_DIR}/etc/fstab ] || die "the restore finished but /etc/fstab is missing — do not reboot"`]
      : ['echo "partial restore (rehearsal): not checking for /etc/fstab"']),
  ].join('\n');
}

function finishScript(): string {
  const M = RESTORE_MOUNT_DIR;
  return [
    ...PRELUDE,
    // The backup leaves out pseudo-filesystems (proc/sys/dev/run) and /tmp: they are recreated empty,
    // because init mounts ON them and a root without them does not boot.
    `mkdir -p ${M}/proc ${M}/sys ${M}/dev ${M}/run ${M}/tmp ${M}/mnt ${M}/media`,
    `chmod 0555 ${M}/proc ${M}/sys; chmod 0755 ${M}/dev ${M}/run ${M}/mnt ${M}/media; chmod 1777 ${M}/tmp`,
    '[ -d ' + M + '/var/tmp ] && chmod 1777 ' + M + '/var/tmp || true',
    'rm -f "$W/env" "$W/pass"',
    'sync',
    `umount -R ${M}`,
    'echo "restored disk unmounted cleanly"',
  ].join('\n');
}

function rebootScript(): string {
  return ['set -eu', '(sleep 3; systemctl reboot --force --force || reboot -f) >/dev/null 2>&1 &', 'echo "rebooting into the restored disk"'].join('\n');
}

/**
 * The full ordered plan. `passphrase` and `obscuredBridgePassword` end up only inside the two
 * `secret` upload steps; callers that print the plan must redact those (see {@link redactStep}).
 */
export function restoreSteps(input: RemoteRestoreInput): RestoreStep[] {
  validateRestoreInput(input);
  const steps: RestoreStep[] = [
    { id: '01-preflight', title: 'Check the target is a rescue system with the right disk', kind: 'script', script: preflightScript(input.targetDisk), destructive: false },
    { id: '02-tools', title: 'Make sure restic and rclone are available (pinned + checksum-verified)', kind: 'script', script: toolsScript(), destructive: false },
    { id: '03-env', title: 'Give the target RAM-only access to the repository', kind: 'upload', path: `${RESTORE_WORK_DIR}/env`, content: targetEnvFile(input), secret: true },
    { id: '04-pass', title: 'Give the target the repository passphrase (RAM only)', kind: 'upload', path: `${RESTORE_WORK_DIR}/pass`, content: `${input.passphrase}\n`, secret: true },
    { id: '05-snapshot', title: `Resolve restore point "${input.snapshot}"`, kind: 'script', script: snapshotScript(input.snapshot), destructive: false },
    { id: '06-layout', title: 'Fetch the boot structures and restore-disk.sh from that restore point', kind: 'script', script: layoutScript(), destructive: false },
    { id: '07-rebuild', title: `ERASE ${input.targetDisk} and rebuild its partitions, boot code and filesystems`, kind: 'script', script: rebuildScript(input.targetDisk, input.sourceDisk), destructive: true },
    { id: '08-files', title: 'Restore every file onto the rebuilt disk', kind: 'script', script: filesScript(input.includes ?? []), destructive: true },
    { id: '09-finish', title: 'Recreate mount points, delete secrets, unmount cleanly', kind: 'script', script: finishScript(), destructive: true },
  ];
  if (input.reboot) steps.push({ id: '10-reboot', title: 'Reboot into the restored disk', kind: 'script', script: rebootScript(), destructive: false });
  return steps;
}

/** A step safe to print: secret uploads show their size, never their content. */
export function redactStep(step: RestoreStep): RestoreStep {
  return step.kind === 'upload' && step.secret ? { ...step, content: `<${String(step.content.length)} bytes, secret>` } : step;
}
