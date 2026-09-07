import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve, sep } from 'node:path';
import { stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { shell, type BrowserWindow, type Session, type WebContents } from 'electron';

/**
 * Renderer hardening. Everything in here is defence in depth on top of
 * `HARDENED_WEB_PREFERENCES` (contextIsolation + sandbox + no nodeIntegration).
 */

/**
 * The only external hosts the app will ever hand to the OS browser.
 *
 * `connect-src 'none'` (production CSP) means the renderer cannot open a socket of its own; without
 * a host allowlist a compromised renderer could still turn `window.open`/`location.href` into an
 * arbitrary outbound GET carrying exfiltrated data (vault names, disk paths, a freshly-typed
 * passphrase held in React state) — the OS browser doing the request that `connect-src` forbids.
 * The app's only legitimate external links are the Tailscale ACL docs and Scramble's site. Matching
 * is on the EXACT hostname, so `tailscale.com.evil.example` is still refused.
 */
const EXTERNAL_HOST_ALLOWLIST = new Set(['tailscale.com', 'scramble.cloud']);

/**
 * The releases page of the repo the update feed points at — the manual-download "Download" link on
 * the platforms `autoUpdate.ts` cannot self-install on (see its module doc comment).
 *
 * Allowlisted as a WHOLE URL rather than by adding `github.com` to the host set above, because a
 * host entry would hand a compromised renderer an arbitrary outbound GET to `github.com/<anything>`
 * — the exfiltration channel this allowlist exists to close, since the path itself carries data
 * just as well as a query string would. There is exactly one github URL this app ever opens, so it
 * is spelled out exactly once. `autoUpdate.ts` imports this constant rather than repeating it, so
 * the link and the rule that permits it cannot drift apart.
 */
export const RELEASES_URL = 'https://github.com/Baurenz/LowScramble-public/releases/latest';
const EXTERNAL_URL_ALLOWLIST = new Set<string>([RELEASES_URL]);

/** Only ever hand a URL to the OS browser if it is plain `https:` to an allowlisted host. */
export function isSafeExternalUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  // `https:` ONLY — not http (downgrade), not file/mailto/javascript/data, and nothing custom.
  if (url.protocol !== 'https:') return false;
  // A credential-carrying URL is never something we want to hand off.
  if (url.username !== '' || url.password !== '') return false;
  if (url.hostname.length === 0) return false;
  if (EXTERNAL_URL_ALLOWLIST.has(raw)) return true;
  return EXTERNAL_HOST_ALLOWLIST.has(url.hostname.toLowerCase());
}

/** Open an external link, or refuse. Returns whether it was opened. */
export async function openExternalSafely(raw: string): Promise<boolean> {
  if (!isSafeExternalUrl(raw)) {
    console.warn('[security] refused to open non-https external URL');
    return false;
  }
  await shell.openExternal(raw);
  return true;
}

/**
 * Syntactic check only: a well-formed absolute path with no NUL. **Not sufficient on its own** —
 * see {@link openDirectorySafely}, which is what actually decides whether a path may be opened.
 */
export function isSafeLocalPath(raw: string): boolean {
  if (raw.length === 0 || raw.includes('\0')) return false;
  return isAbsolute(raw);
}

/**
 * A Windows UNC path (`\\server\share\…`), in either slash form.
 *
 * Both forms matter: `resolve()` normalises `//host/share` to `\\host\share`, so a check that only
 * matched backslashes would let the forward-slash spelling take a different branch and still end up
 * dialling the same host.
 */
export function isUncPath(raw: string): boolean {
  return /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(raw);
}

/** A Windows device-namespace path (`\\?\…`, `\\.\…`) — never something to hand to the shell. */
export function isDeviceNamespacePath(raw: string): boolean {
  return /^[\\/]{2}[?.][\\/]/.test(raw);
}

/**
 * The `\\server\share` prefix of a UNC path, normalised for comparison — or `undefined`.
 *
 * Used to test a path against the mirrors the user actually configured. Compared case-insensitively
 * because Windows hostnames and share names are.
 */
export function uncSharePrefix(raw: string): string | undefined {
  const m = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)/.exec(raw);
  if (m === null) return undefined;
  return `\\\\${(m[1] ?? '').toLowerCase()}\\${(m[2] ?? '').toLowerCase()}`;
}

/**
 * Open a DIRECTORY in the OS file manager, or refuse.
 *
 * Three deliberate restrictions, each closing something the first version of this got wrong:
 *
 *  1. **Directories only.** `shell.openPath` is `ShellExecute` — handed a file it *runs* it with its
 *     default handler, so an `.exe`/`.bat`/`.lnk`/`.scr` path would be arbitrary code execution
 *     rather than a file-manager window. This app's whole renderer-hardening premise (see the head
 *     of this module) is that a compromised renderer must not be able to reach such a primitive, and
 *     "open the folder this path is in" is the entire feature — opening a file was never wanted.
 *  2. **No device-namespace paths** (`\\?\`, `\\.\`) — those address raw devices and volumes, not
 *     user folders, and nothing legitimate here produces one.
 *  3. **UNC hosts must be allowlisted by the caller.** A UNC path names a network host the *caller*
 *     chose, and opening one makes Windows dial it over SMB and authenticate with the logged-in
 *     user's credentials — the classic NTLM leak/relay primitive, plus a data-exfiltration channel
 *     (the path segments are attacker-controlled and reach the network as a DNS/SMB lookup). This
 *     codebase already refuses UNC for exactly that reason on the daemon's own file browser
 *     (`packages/daemon/src/fsBrowse.ts`'s `isUncOrDevicePath`, with the reasoning written out); an
 *     earlier draft of this function exempted UNC from every check on the grounds that it "names its
 *     host explicitly, so it is never ambiguous", which confused *unambiguous* with *safe* and
 *     reintroduced precisely what that rule exists to prevent. `allowedUncPrefixes` is therefore
 *     mandatory for a UNC path: `handlers.ts` passes the `localMirrorUnc` values the user configured,
 *     so only shares this app was told about can be reached.
 */
export async function openDirectorySafely(
  raw: string,
  allowedUncPrefixes: readonly string[] = [],
): Promise<{ ok: boolean; error?: string }> {
  if (!isSafeLocalPath(raw)) {
    console.warn('[security] refused to open a non-absolute path');
    return { ok: false, error: 'Not a valid local path.' };
  }
  if (isDeviceNamespacePath(raw)) {
    console.warn('[security] refused to open a device-namespace path');
    return { ok: false, error: 'Not a valid local path.' };
  }

  // Resolve FIRST, then re-test: `resolve()` collapses `..` and normalises `//host/share` into the
  // backslash form, so a path that did not look like UNC on the way in can be one on the way out.
  const resolved = resolve(raw);

  if (isUncPath(resolved) || isUncPath(raw)) {
    const prefix = uncSharePrefix(resolved);
    const allowed = new Set(
      allowedUncPrefixes.map((p) => uncSharePrefix(p)).filter((p): p is string => p !== undefined),
    );
    if (prefix === undefined || !allowed.has(prefix)) {
      console.warn('[security] refused to open a UNC path outside the configured mirrors');
      return { ok: false, error: 'That network location is not one of your configured shares.' };
    }
  }

  // Directories only — see (1) above. `stat` follows links, which is what we want: the decision is
  // about what the path actually resolves to, not how it is spelled.
  let target: Stats;
  try {
    target = await stat(resolved);
  } catch {
    return { ok: false, error: 'That folder could not be found — it may be offline or removed.' };
  }
  if (!target.isDirectory()) {
    console.warn('[security] refused to open a path that is not a directory');
    return { ok: false, error: 'That path is not a folder.' };
  }

  const error = await shell.openPath(resolved);
  return error === '' ? { ok: true } : { ok: false, error };
}

/**
 * Is this URL the app's own content?
 *
 * dev  : the Vite dev server origin (exact origin match, not a prefix match).
 * prod : a `file:` URL under the packaged renderer directory.
 */
export function makeAppUrlPredicate(devServerUrl: string | undefined, rendererDir: string) {
  const devOrigin = devServerUrl ? safeOrigin(devServerUrl) : undefined;
  const dir = resolve(rendererDir);
  const dirWithSep = dir.endsWith(sep) ? dir : dir + sep;
  return (raw: string): boolean => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return false;
    }
    if (devOrigin !== undefined && url.protocol !== 'file:') {
      return url.origin === devOrigin;
    }
    if (url.protocol !== 'file:') return false;
    // Reject any percent-encoded path separator outright. `new URL()` only collapses *literal* `/`
    // segments (and even `%2e%2e`), but leaves `%2f`/`%5c` encoded; `decodeURIComponent` then turns
    // them back into separators — re-introducing `..` segments that a string-prefix test would
    // wrongly accept as "inside the renderer dir", i.e. an arbitrary-local-file traversal.
    if (/%2f|%5c/i.test(url.pathname)) return false;
    let filePath: string;
    try {
      filePath = fileURLToPath(url);
    } catch {
      return false;
    }
    // Containment on a REAL resolved path (`..` collapsed after decoding), not a raw string prefix.
    const resolved = resolve(filePath);
    return resolved === dir || resolved.startsWith(dirWithSep);
  };
}

function safeOrigin(raw: string): string | undefined {
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

/**
 * Applied to EVERY `WebContents` the app ever creates (via `app.on('web-contents-created')`), not
 * just the main window — a handler attached only to the main window would miss anything a bug or
 * an injected script managed to spawn.
 */
export function hardenWebContents(contents: WebContents, isAppUrl: (url: string) => boolean): void {
  // 1. No new windows, ever. External https links are handed to the OS browser instead.
  contents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url);
    return { action: 'deny' };
  });

  // 2. No in-page navigation away from our own origin. A control whose job is to *block* must only
  //    block — it must not convert the blocked navigation into a privileged `shell.openExternal`
  //    (that turned every renderer-driven `location.href` into an outbound OS-browser request,
  //    defeating `connect-src 'none'`). Intentional external links go through the explicit
  //    `openExternal` IPC and its allowlist, never through a navigation side effect.
  contents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      console.warn('[security] blocked in-page navigation to a foreign origin');
    }
  });

  // 3. Same rule for redirects that happen after a navigation has started.
  contents.on('will-redirect', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      console.warn('[security] blocked redirect to a foreign origin');
    }
  });

  // 4. `<webview>` is disabled in webPreferences; refuse to attach one even if that is ever missed.
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
    console.warn('[security] blocked <webview> attach');
  });
}

/**
 * Deny every powerful web permission (camera, mic, geolocation, notifications, clipboard-read, …).
 * A sync client's UI needs none of them, so the answer is a blanket no rather than a list to keep
 * up to date.
 */
export function lockDownSession(session: Session): void {
  session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  // Nothing in this app loads remote content; block any attempt to.
  session.setDisplayMediaRequestHandler((_req, cb) => cb({}));
}

/** Belt-and-braces: reassert the CSP as a real response header, in addition to the `<meta>` tag. */
export function applyCspHeader(session: Session, policy: string): void {
  session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy],
        'X-Content-Type-Options': ['nosniff'],
      },
    });
  });
}

/** Keep a hidden window from being tampered with while it lives in the tray. */
export function hardenWindow(win: BrowserWindow): void {
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[security] renderer process gone:', details.reason);
  });
}
