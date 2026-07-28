import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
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
 * The app's only legitimate external links are the Tailscale ACL docs, Scramble's site, and this
 * repo's GitHub Releases page (the manual-update "Download" link on platforms `autoUpdate.ts`
 * cannot self-install on — see its module doc comment).
 */
const EXTERNAL_HOST_ALLOWLIST = new Set(['tailscale.com', 'scramble.cloud', 'github.com']);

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
