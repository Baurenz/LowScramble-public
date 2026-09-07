import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeExternalUrl, makeAppUrlPredicate } from './security.js';

// ── external-link allowlist (finding: connect-src 'none' bypass) ───────────────

void test('isSafeExternalUrl allows only https to allowlisted hosts', () => {
  // The one legitimate external link the app ships (Tailscale ACL docs).
  assert.equal(isSafeExternalUrl('https://tailscale.com/kb/1018/acls'), true);
  assert.equal(isSafeExternalUrl('https://scramble.cloud/account'), true);
  // The manual-update download link (autoUpdate.ts) on platforms that cannot self-install — one
  // exact URL, NOT the github.com host, so the path cannot be used as an exfiltration channel.
  assert.equal(isSafeExternalUrl('https://github.com/Baurenz/LowScramble-public/releases/latest'), true);

  // Regression: a compromised renderer could otherwise turn window.open/location.href into an
  // arbitrary outbound GET (exfiltration channel) that defeats `connect-src 'none'`.
  assert.equal(isSafeExternalUrl('https://evil.example/x?d=leak'), false);
  assert.equal(isSafeExternalUrl('https://tailscale.com.evil.example/'), false);
  assert.equal(isSafeExternalUrl('https://github.com.evil.example/'), false);
  assert.equal(isSafeExternalUrl('https://notgithub.com/'), false);
  // github.com is allowlisted as ONE exact URL, never as a host: neither a sibling path nor an
  // appended query may be handed to the OS browser.
  assert.equal(isSafeExternalUrl('https://github.com/'), false);
  assert.equal(isSafeExternalUrl('https://github.com/Baurenz/LowScramble-public/releases/exfil'), false);
  assert.equal(
    isSafeExternalUrl('https://github.com/Baurenz/LowScramble-public/releases/latest?leak=secret'),
    false,
  );
  // Still-blocked non-https and credentialed forms.
  assert.equal(isSafeExternalUrl('http://tailscale.com/'), false);
  assert.equal(isSafeExternalUrl('https://user:pass@tailscale.com/'), false);
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalUrl('not a url'), false);
});

// ── file: containment (finding: %2f/%5c traversal out of the renderer dir) ─────

void test('makeAppUrlPredicate contains file: URLs to the renderer directory', () => {
  const dir = '/home/x/out/renderer';
  const isAppUrl = makeAppUrlPredicate(undefined, dir);

  // The app's own entry point and assets are accepted.
  assert.equal(isAppUrl('file:///home/x/out/renderer/index.html'), true);
  assert.equal(isAppUrl('file:///home/x/out/renderer/assets/app.js'), true);

  // Regression: %2f / %5c survive `new URL()` and, once decoded, re-introduce `..` segments that a
  // raw string-prefix test wrongly accepted — a traversal to an arbitrary local file (keystore,
  // ssh key). Both the encoded-separator reject and the resolve-after-decode containment stop it.
  assert.equal(
    isAppUrl('file:///home/x/out/renderer/a%2f..%2f..%2f..%2f.config/scramblesync/keystore.enc'),
    false,
  );
  assert.equal(isAppUrl('file:///home/x/out/renderer/..%5c..%5cetc/passwd'), false);
  // Literal `..` is already collapsed by new URL(), but must still not escape.
  assert.equal(isAppUrl('file:///home/x/out/renderer/../../etc/passwd'), false);
  // A sibling directory that merely shares a string prefix is not "inside".
  assert.equal(isAppUrl('file:///home/x/out/renderer-evil/index.html'), false);
  // A non-file foreign origin is refused (no dev server configured here).
  assert.equal(isAppUrl('https://evil.example/'), false);
});

void test('makeAppUrlPredicate accepts the dev-server origin only for non-file URLs', () => {
  const isAppUrl = makeAppUrlPredicate('http://localhost:5173', '/home/x/out/renderer');
  assert.equal(isAppUrl('http://localhost:5173/index.html'), true);
  assert.equal(isAppUrl('http://localhost:5173/@vite/client'), true);
  assert.equal(isAppUrl('http://evil.example:5173/'), false);
});
