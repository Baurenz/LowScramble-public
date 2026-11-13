/**
 * Remote restore plan: scripts that run as root on another machine, so every rule that keeps them
 * from erasing the wrong thing, leaking a secret or executing a surprise is pinned here.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';

import {
  RCLONE_RELEASE,
  RESTIC_RELEASE,
  RESTORE_WORK_DIR,
  RemoteRestoreError,
  redactStep,
  restoreSteps,
  targetEnvFile,
  validateRestoreInput,
  type RemoteRestoreInput,
} from './remoteRestore.js';

const base: RemoteRestoreInput = {
  repoPath: 'machine-backups/cloudserver-linux',
  snapshot: 'latest',
  targetDisk: '/dev/sda',
  tunnelPort: 19000,
  bridgeUser: 'admin',
  obscuredBridgePassword: 'AbCdEf0123456789_-AbCdEf',
  passphrase: 'correct horse battery staple',
  reboot: true,
};

test('the plan runs in the safe order, with exactly the destructive steps flagged', () => {
  const steps = restoreSteps(base);
  assert.deepEqual(steps.map((s) => s.id), ['01-preflight', '02-tools', '03-env', '04-pass', '05-snapshot', '06-layout', '07-rebuild', '08-files', '09-finish', '10-reboot']);
  const destructive = steps.filter((s) => s.kind === 'script' && s.destructive).map((s) => s.id);
  assert.deepEqual(destructive, ['07-rebuild', '08-files', '09-finish']);
  // nothing before the rebuild can write to the disk: no mkfs/dd/sfdisk/wipefs text in those scripts
  for (const s of steps.slice(0, 6)) {
    if (s.kind === 'script') assert.ok(!/\b(mkfs|dd |sfdisk|sgdisk|wipefs|restore-disk\.sh)\b/.test(s.script.replace(/restore-disk\.sh" ]/g, '')) || s.id === '06-layout', s.id);
  }
});

test('the rebuild step passes the exact disk to --yes-erase and only that disk', () => {
  const s = restoreSteps(base).find((x) => x.id === '07-rebuild');
  assert.ok(s?.kind === 'script');
  assert.match(s.script, /--yes-erase "\/dev\/sda"/);
  assert.equal((s.script.match(/\/dev\/[a-z0-9]+/g) ?? []).filter((d) => d !== '/dev/sda' && d !== '/dev/shm').length, 0);
});

test('preflight refuses a mounted target (the installed system is running) and a non-whole-disk', () => {
  const s = restoreSteps(base)[0];
  assert.ok(s?.kind === 'script');
  assert.match(s.script, /is mounted — you are running the INSTALLED system/);
  assert.match(s.script, /is not a whole disk/);
});

test('secrets only ever appear in the two secret uploads, and redaction hides them', () => {
  const steps = restoreSteps(base);
  for (const s of steps) {
    const text = s.kind === 'script' ? s.script : s.content;
    const hasSecret = text.includes(base.passphrase) || text.includes(base.obscuredBridgePassword);
    assert.equal(hasSecret, s.kind === 'upload' && s.secret, s.id);
  }
  const printed = JSON.stringify(steps.map(redactStep));
  assert.ok(!printed.includes(base.passphrase) && !printed.includes(base.obscuredBridgePassword));
});

test('secrets go to the RAM disk, never to a path on the disk being erased', () => {
  for (const s of restoreSteps(base)) if (s.kind === 'upload') assert.ok(s.path.startsWith(`${RESTORE_WORK_DIR}/`) && RESTORE_WORK_DIR.startsWith('/dev/shm/'));
  const fin = restoreSteps(base).find((x) => x.id === '09-finish');
  assert.ok(fin?.kind === 'script' && /rm -f "\$W\/env" "\$W\/pass"/.test(fin.script) && fin.script.indexOf('rm -f') < fin.script.indexOf('umount'));
});

test('the finish step recreates the mount points the backup leaves out', () => {
  const fin = restoreSteps(base).find((x) => x.id === '09-finish');
  assert.ok(fin?.kind === 'script');
  for (const d of ['proc', 'sys', 'dev', 'run', 'tmp']) assert.match(fin.script, new RegExp(`/mnt/restore/${d}`));
  assert.match(fin.script, /chmod 1777 \/mnt\/restore\/tmp/);
});

test('env file: loopback bridge, obscured password, the machine repo, quoted values only', () => {
  const env = targetEnvFile(base);
  assert.match(env, /RCLONE_CONFIG_SCRAMBLE_URL='http:\/\/127\.0\.0\.1:19000\/'/);
  assert.match(env, /RESTIC_REPOSITORY='rclone:scramble:machine-backups\/cloudserver-linux'/);
  assert.match(env, new RegExp(`RESTIC_PASSWORD_FILE='${RESTORE_WORK_DIR}/pass'`));
  assert.ok(!env.includes(base.passphrase));
  for (const line of env.trim().split('\n')) assert.match(line, /^[A-Z][A-Z0-9_]*='[^'"$`\\]*'$/);
});

test('hostile input is refused by name, never escaped', () => {
  const bad = (patch: Partial<RemoteRestoreInput>, field: string): void =>
    assert.throws(() => validateRestoreInput({ ...base, ...patch }), (e: unknown) => e instanceof RemoteRestoreError && e.field === field, field);
  bad({ repoPath: 'machine-backups/../x' }, 'repoPath');
  bad({ repoPath: 'backups/x' }, 'repoPath');
  bad({ repoPath: 'machine-backups/a b' }, 'repoPath');
  bad({ snapshot: 'latest; reboot' }, 'snapshot');
  bad({ snapshot: 'XYZ' }, 'snapshot');
  bad({ targetDisk: '/dev/sda; rm -rf /' }, 'targetDisk');
  bad({ targetDisk: 'sda' }, 'targetDisk');
  bad({ targetDisk: '/dev/disk/by-id/x' }, 'targetDisk');
  bad({ sourceDisk: 'sda/../x' }, 'sourceDisk');
  bad({ tunnelPort: 80 }, 'tunnelPort');
  bad({ bridgeUser: 'a b' }, 'bridgeUser');
  bad({ obscuredBridgePassword: "x'; reboot; '" }, 'obscuredBridgePassword');
  bad({ passphrase: 'short' }, 'passphrase');
  bad({ passphrase: 'line one\nline two' }, 'passphrase');
  bad({ includes: ['/etc; reboot'] }, 'includes');
  bad({ includes: ['/etc/../root'] }, 'includes');
});

test('pinned tool downloads are https, version-pinned, and carry a 64-hex digest', () => {
  for (const r of [RESTIC_RELEASE, RCLONE_RELEASE]) {
    assert.ok(r.url.startsWith('https://') && r.url.includes(r.version));
    assert.match(r.sha256, /^[0-9a-f]{64}$/);
  }
});

test('every generated script is syntactically valid bash', () => {
  for (const s of restoreSteps({ ...base, sourceDisk: 'sda', includes: ['/etc', '/boot/*'] })) {
    if (s.kind !== 'script') continue;
    execFileSync('bash', ['-n'], { input: s.script });
  }
  for (const s of restoreSteps(base)) {
    if (s.kind !== 'script') continue;
    execFileSync('bash', ['-n'], { input: s.script });
  }
});

test('--no-reboot omits the reboot step; includes restrict only the file restore', () => {
  const steps = restoreSteps({ ...base, reboot: false, includes: ['/etc'] });
  assert.ok(!steps.some((s) => s.id === '10-reboot'));
  const files = steps.find((s) => s.id === '08-files');
  const rebuild = steps.find((s) => s.id === '07-rebuild');
  assert.ok(files?.kind === 'script' && /--include '\/etc'/.test(files.script));
  assert.ok(rebuild?.kind === 'script' && !rebuild.script.includes('--include'));
});
