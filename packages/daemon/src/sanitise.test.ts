import assert from 'node:assert/strict';
import test from 'node:test';
import { REDACTED, isSecretKey, stripSecrets } from './sanitise.js';
import { parseDriveUsage, parseSessionStatus, parseUploadQuota } from './session.js';

void test('secret-shaped keys are replaced, everywhere in the tree', () => {
  const stripped = stripSecrets({
    deviceName: 'example-host',
    rclonePath: '/usr/bin/rclone',
    nested: { apiToken: 'tok', inner: { password: 'p', passphrase: 'q' } },
    list: [{ secret: 's' }, { keep: 'me' }],
  }) as Record<string, unknown>;

  assert.equal(stripped['deviceName'], 'example-host');
  assert.equal(stripped['rclonePath'], '/usr/bin/rclone');
  const nested = stripped['nested'] as Record<string, unknown>;
  assert.equal(nested['apiToken'], REDACTED);
  const inner = nested['inner'] as Record<string, unknown>;
  assert.equal(inner['password'], REDACTED);
  assert.equal(inner['passphrase'], REDACTED);
  const list = stripped['list'] as Record<string, unknown>[];
  assert.equal(list[0]?.['secret'], REDACTED);
  assert.equal(list[1]?.['keep'], 'me');
});

void test('structure and length are preserved — nothing is truncated', () => {
  const vaults = Array.from({ length: 120 }, (_, i) => ({ id: `v${String(i)}`, name: 'x'.repeat(900) }));
  const stripped = stripSecrets({ vaults }) as { vaults: { id: string; name: string }[] };
  assert.equal(stripped.vaults.length, 120);
  assert.equal(stripped.vaults[119]?.name.length, 900);
});

void test('a key reference is not a key, and survives', () => {
  const stripped = stripSecrets({ cryptKeyRef: 'vault:v1:crypt' }) as Record<string, unknown>;
  assert.equal(stripped['cryptKeyRef'], 'vault:v1:crypt');
  assert.equal(isSecretKey('cryptKeyRef'), false);
  assert.equal(isSecretKey('RCLONE_CONFIG_V1_PASSWORD'), true);
});

void test('session status parsing distinguishes logged in from logged out', () => {
  const loggedIn = parseSessionStatus(
    ['Logged in:', '  User: user', '  Email: someone@example.org', '  Session Key: present'].join('\n'),
  );
  assert.deepEqual(loggedIn, { loggedIn: true, user: 'user', email: 'someone@example.org' });
  assert.deepEqual(parseSessionStatus('Not logged in. Use "scramble-cli login" first.'), {
    loggedIn: false,
  });
  assert.deepEqual(parseSessionStatus(''), { loggedIn: false });
});

void test('drive usage parses to decimal bytes and derives the quota', () => {
  const usage = parseDriveUsage(
    ['Drive Usage:', '  Used:       25.80 GB', '  Available:  19.97 TB', '  Usage:      0.1%'].join('\n'),
  );
  assert.equal(usage.usedBytes, 25_800_000_000);
  // used + available — the CLI reports no total of its own.
  assert.equal(usage.quotaBytes, 25_800_000_000 + 19_970_000_000_000);
});

void test('unparseable drive usage yields nothing rather than a wrong number', () => {
  assert.deepEqual(parseDriveUsage('Drive Usage:\n  Used: lots\n'), {});
});

/**
 * Captured VERBATIM from `scramble-cli info` on 2026-07-27 — the block that ends the guessing.
 *
 * Until this landed, the daily allowance was inferred from a device-local ledger and could only be
 * presented as a lower bound ("at least 2 GB used"). The server had been reporting the real
 * account-wide figure all along, in the very same call the daemon already made for drive usage.
 */
const REAL_INFO = [
  'Drive Usage:',
  '────────────────────────────────────────',
  '  Used:       12.23 GB',
  '  Available:  19.99 TB',
  '  Usage:      0.1%',
  '  [------------------------------]',
  '',
  'Daily Upload Quota:',
  '────────────────────────────────────────',
  '  Remaining: 70 GB of 70 GB',
  '  Uploaded:  0 B',
  '  Reset in:  12:28',
].join('\n');

void test('parseUploadQuota reads the account-wide allowance from real CLI output', () => {
  const at = 1_800_000_000_000;
  const quota = parseUploadQuota(REAL_INFO, at);
  assert.equal(quota.capBytes, 70_000_000_000);
  // "0 B" must parse as zero, not fall through as absent — an absent figure sends the daemon back
  // to the ledger, which would report 2 GB used when the account is actually untouched.
  assert.equal(quota.usedBytes, 0);
  assert.equal(quota.remainingBytes, 70_000_000_000);
  // "Reset in" is an INTERVAL, not a timestamp — 12 h 28 m from the caller's clock.
  assert.equal(quota.resetAt, at + (12 * 60 + 28) * 60_000);
});

void test('parseUploadQuota takes the cap from after "of", not the remainder', () => {
  const quota = parseUploadQuota('  Remaining: 54.2 GB of 70 GB\n  Uploaded:  15.8 GB\n', 0);
  assert.equal(quota.remainingBytes, 54_200_000_000);
  assert.equal(quota.capBytes, 70_000_000_000);
  assert.equal(quota.usedBytes, 15_800_000_000);
});

void test('parseUploadQuota returns nothing rather than guessing when the block is absent', () => {
  // An older CLI has no such block. The daemon must fall back to the local ledger and say so,
  // never invent a cap — a wrong cap is worse than an honest floor.
  assert.deepEqual(parseUploadQuota('Drive Usage:\n  Used: 1 GB\n', 0), {});
});
