import { lstatSync, mkdirSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = 'scramblesync';

/**
 * `node:child_process` + `node:util`, loaded only when a Tailscale IP is actually asked for.
 *
 * They are imported lazily because `index.ts` re-exports this module, so ANY value import from
 * `@lowscramble/ipc` in the Electron renderer drags them into the browser bundle — where Vite
 * externalises them and the build then dies on `"promisify" is not exported by
 * "__vite-browser-external"`. A dynamic import inside the one function that needs them is never
 * reached in a renderer, so the bundle no longer has to resolve them at all. (The fs/net/os/path
 * imports above only warn — Vite fails the build on a named export it cannot provide.)
 */
async function execFileAsync(file: string, args: string[]): Promise<{ stdout: string }> {
  const [{ execFile }, { promisify }] = await Promise.all([
    import('node:child_process'),
    import('node:util'),
  ]);
  return promisify(execFile)(file, args);
}

/** Same-host transport: a Unix domain socket (POSIX) or a named pipe (Windows). */
export interface UnixControlTarget {
  kind: 'unix';
  /** Value passed to `net`/`http` `.listen()` and used by the client to connect. */
  path: string;
  /** POSIX only: directory that must exist with 0700 perms. Omitted for Windows named pipes. */
  dir?: string;
}

/**
 * Cross-host transport (ADR-0007): TCP bound to a Tailscale tailnet IPv4 address only. `host` MUST
 * fall inside `100.64.0.0/10` — both the client and `ControlServer` validate this before use, so a
 * hand-constructed target can't bypass the guard by skipping `tailscaleControlTarget()`.
 */
export interface TcpControlTarget {
  kind: 'tcp';
  host: string;
  port: number;
}

export type ControlSocketTarget = UnixControlTarget | TcpControlTarget;

/** Default port for the ADR-0007 Tailscale-bound listener. */
export const DEFAULT_TAILSCALE_PORT = 47433;

/**
 * POSIX runtime dir for the control socket. Prefers `$XDG_RUNTIME_DIR` (per-user, 0700, tmpfs —
 * the systemd-managed case). Falls back to a directory under the OS temp dir named by numeric
 * UID (not `$USER`, which can be unset/spoofed/shared) — `ensureSecureDir` then verifies that
 * directory is actually safe to use before anything binds to it.
 */
function posixRuntimeDir(): string {
  const xdg = process.env['XDG_RUNTIME_DIR'];
  if (xdg) return join(xdg, APP);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return join(tmpdir(), `${APP}-${uid}`);
}

/**
 * Default same-host control-plane endpoint (ADR-0004): a Unix domain socket under the runtime dir
 * on POSIX, a named pipe on Windows. Kernel-enforced access control; no TCP port.
 */
export function controlSocketPath(): UnixControlTarget {
  if (process.platform === 'win32') {
    return { kind: 'unix', path: `\\\\.\\pipe\\${APP}-control` };
  }
  const dir = posixRuntimeDir();
  return { kind: 'unix', path: join(dir, 'control.sock'), dir };
}

/**
 * Create `dir` (mode `0700`) and verify it is actually safe to bind a socket into: not a symlink,
 * owned by the current user, and not group/other-accessible. `mkdirSync(..., {recursive:true})`
 * silently no-ops on an EXISTING directory regardless of who owns it or what mode it has — under
 * a shared base like `/tmp`, another local user could pre-create
 * `scramblesync-<uid>/` (or a symlink) ahead of us and hijack the control socket. This check
 * refuses to proceed rather than trusting a pre-existing directory. POSIX only; no-op on Windows
 * (named pipes have their own OS-level ACL model).
 */
export function ensureSecureDir(dir: string): void {
  if (process.platform === 'win32') return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to use ${dir}: it is a symlink`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Refusing to use ${dir}: owned by uid ${st.uid}, not ours`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`Refusing to use ${dir}: insecure permissions ${(st.mode & 0o777).toString(8)}`);
  }
}

/**
 * Refuse anything not inside Tailscale's CGNAT range (`100.64.0.0/10` — RFC 6598, the block
 * Tailscale assigns tailnet IPv4 addresses from; concretely `100.64.0.0`–`100.127.255.255`).
 *
 * **Two checks, in order, and the order matters:**
 * 1. `net.isIPv4(host)` — is this a *canonical* IPv4 literal at all? A regex like `\d{1,3}` per
 *    octet is NOT equivalent to this: it accepts `"100.64.0.999"` and `"100.64.00.01"`, which
 *    `net.isIPv4` correctly rejects. Node's own `server.listen({host})` / `http.request({host})`
 *    use this same literal-vs-hostname distinction internally — if a string fails `isIPv4`, Node
 *    treats it as a *hostname* and performs a real DNS lookup instead of binding/dialing it
 *    literally. An earlier version of this function used only the octet-unbounded regex, so a
 *    malformed value that passed validation could still reach `.listen()`/`http.request()` as an
 *    apparent hostname, resolve via DNS to an attacker-influenced or hijacked address, and defeat
 *    the entire "tailnet-only" guarantee this function exists to enforce (caught by adversarial
 *    review before ship — see the vault DECISIONS.md ADR-0007's hardening note).
 * 2. Only once (1) guarantees four genuine 0–255 octets does checking the numeric range make sense.
 *
 * Runs at the point of use in `ControlServer`/`ControlClient` — not only in
 * `tailscaleControlTarget()` below — so a hand-constructed `{kind:'tcp', host, port}` target can't
 * bypass it by skipping the factory.
 */
export function assertTailscaleRange(host: string): void {
  if (!isIPv4(host)) {
    throw new Error(
      `Refusing to bind/connect: "${host}" is not a literal IPv4 address (ADR-0007). This ` +
        `transport must never resolve a hostname — only dial/bind a literal Tailscale IP.`,
    );
  }
  const octets = host.split('.').map(Number);
  const [first, second] = octets;
  if (first !== 100 || second === undefined || second < 64 || second > 127) {
    throw new Error(
      `Refusing to bind/connect: "${host}" is not in Tailscale's 100.64.0.0/10 range (ADR-0007). ` +
        `Never bind this listener to 0.0.0.0 or a plain LAN/loopback address.`,
    );
  }
}

/**
 * Resolve this host's Tailscale IPv4 address: `$SCRAMBLESYNC_TAILSCALE_IP` override, else
 * `tailscale ip -4`. Validates the result is actually in-range before returning it.
 */
export async function resolveTailscaleIPv4(): Promise<string> {
  const override = process.env['SCRAMBLESYNC_TAILSCALE_IP'];
  if (override) {
    assertTailscaleRange(override);
    return override;
  }
  const { stdout } = await execFileAsync('tailscale', ['ip', '-4']);
  const ip = stdout.trim().split('\n')[0]?.trim();
  if (!ip) throw new Error('"tailscale ip -4" returned no address — is tailscaled running?');
  assertTailscaleRange(ip);
  return ip;
}

/**
 * Cross-host control-plane endpoint (ADR-0007): TCP bound to this host's Tailscale IPv4 address.
 * Never use a wildcard/LAN/loopback address here — see `assertTailscaleRange`.
 */
export async function tailscaleControlTarget(port: number = DEFAULT_TAILSCALE_PORT): Promise<TcpControlTarget> {
  const host = await resolveTailscaleIPv4();
  return { kind: 'tcp', host, port };
}
