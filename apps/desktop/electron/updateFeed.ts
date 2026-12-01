/**
 * Where the app looks for updates when it is NOT the default GitHub feed.
 *
 * Pure (no `electron` import) so it runs under `npm test`.
 *
 * Why this exists: the release feed on the private mirror is unreadable without a credential, and a
 * credential inside a shipped app is a published credential. A self-hosted feed on the tailnet
 * needs none — only the user's own devices can reach it — and the address lives in a local
 * preference (`update-prefs.json` → `feedUrl`, or `$LOWSCRAMBLE_UPDATE_FEED`), never in the build,
 * so no private address ships in an installer.
 *
 * Plain `http://` is accepted ONLY for a host that is not on the public internet (loopback, a
 * Tailscale 100.64.0.0/10 address, or a `*.ts.net` name). Anything else must be `https://`, so a
 * typo or a tampered preference cannot quietly downgrade the update channel on an open network.
 */

/** True for IPv4 loopback or an address in Tailscale's 100.64.0.0/10 range. */
function isPrivateTransport(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.ts.net')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m === null) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((part) => Number(part) > 255)) return false;
  if (a === 127) return true;
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * A usable feed base URL, or `undefined` when `raw` is absent/empty/unacceptable.
 * Returned with a trailing slash, which is what electron-updater's generic provider expects.
 */
export function parseFeedUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 300) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.search !== '' || url.hash !== '') return undefined;
  if (url.protocol === 'https:') {
    // fall through
  } else if (url.protocol === 'http:') {
    if (!isPrivateTransport(url.hostname)) return undefined;
  } else {
    return undefined;
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}
