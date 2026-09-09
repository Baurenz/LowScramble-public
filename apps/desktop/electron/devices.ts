/**
 * Tailnet device discovery for the connection switcher.
 *
 * The GUI should feel like Synology Drive's device list: open it and see the machines you can
 * drive, with your own machine the default. This enumerates the tailnet with the LOCAL `tailscale`
 * CLI (this runs on the GUI machine, never through the daemon control API — discovery is about
 * *finding* daemons, so it can't depend on already being connected to one) and probes each peer's
 * control port to guess whether a LowScramble daemon is actually running there.
 *
 * **Presence is probed with a raw TCP connect, deliberately not a `/health` call.** A TCP health
 * check requires the ADR-0007 bearer token (the server 401s without it), and discovery must work
 * before any token is entered. "Port accepts a connection" is a good-enough daemon-present hint;
 * an actual connection attempt with the token is what confirms it.
 */
import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync } from 'node:fs';
import { assertTailscaleRange, DEFAULT_TAILSCALE_PORT } from '@lowscramble/ipc';
import { SCRAMBLE_CLOUD_DEVICE_ID, type DeviceCandidate, type StorageBinding } from './bridge-api.js';

/** Only these can actually run the Node daemon — filters out phones/tablets on the tailnet. */
const DAEMON_CAPABLE_OS = new Set(['linux', 'windows', 'macos', 'darwin']);

interface TailscalePeer {
  HostName?: string;
  DNSName?: string;
  OS?: string;
  Online?: boolean;
  TailscaleIPs?: string[];
}

interface TailscaleStatus {
  Self?: TailscalePeer;
  Peer?: Record<string, TailscalePeer>;
}

/**
 * Locate the `tailscale` CLI: prefer the known ABSOLUTE install path, fall back to the bare name.
 *
 * Absolute-first matters two ways. On macOS a Finder/Dock-launched Electron app inherits a minimal
 * PATH (`/usr/bin:/bin:/usr/sbin:/sbin`) that excludes `/usr/local/bin` where the CLI lives, so a
 * bare-name lookup would ENOENT and silently show no tailnet devices. And on Windows, resolving a
 * bare name goes through CreateProcess's search order — application dir and cwd BEFORE PATH — so a
 * planted `tailscale.exe` in a writable cwd could be run; dialing the absolute install path avoids
 * that. The bare name is only the last resort, for a non-standard install that is on PATH.
 */
function tailscaleBinary(): string {
  const absolute =
    process.platform === 'win32'
      ? ['C:\\Program Files\\Tailscale\\tailscale.exe']
      : process.platform === 'darwin'
        ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']
        : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
  for (const c of absolute) {
    if (existsSync(c)) return c;
  }
  return 'tailscale';
}

function firstIPv4(ips: string[] | undefined): string | undefined {
  return ips?.find((ip) => !ip.includes(':'));
}

/** Run `tailscale status --json`; resolves to null if Tailscale is absent or errors out. */
async function tailscaleStatus(): Promise<TailscaleStatus | null> {
  return new Promise((resolve) => {
    execFile(tailscaleBinary(), ['status', '--json'], { timeout: 4_000 }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(stdout) as TailscaleStatus);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Does *something* accept a TCP connection on host:port within the timeout? */
async function portOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const done = (result: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Discover drivable devices. Always returns at least the local machine (so the switcher works even
 * with Tailscale down); tailnet peers are included when they can run a daemon, with a probed
 * `hasDaemon` hint. `tokenFor` is injected so the caller (the handler) supplies the keychain-backed
 * lookup without this module importing the ConnectionStore.
 */
export async function discoverDevices(
  tokenFor: (host: string, port: number) => Promise<string | undefined>,
  storageBindings: Record<string, StorageBinding> = {},
): Promise<DeviceCandidate[]> {
  const status = await tailscaleStatus();
  const port = DEFAULT_TAILSCALE_PORT;

  const selfHost = status?.Self?.HostName;
  const local: DeviceCandidate = {
    id: 'local',
    kind: 'local',
    role: 'daemon',
    hostname: selfHost ?? 'this device',
    online: true,
    isThisDevice: true,
    hasDaemon: false, // filled below
    hasToken: false, //  local needs none
  };

  const peers = status?.Peer ? Object.values(status.Peer) : [];
  const tailnet: DeviceCandidate[] = [];
  for (const peer of peers) {
    const ip = firstIPv4(peer.TailscaleIPs);
    const os = peer.OS?.toLowerCase();
    if (ip === undefined || os === undefined || !DAEMON_CAPABLE_OS.has(os)) continue;
    if (peer.Online !== true) continue;
    // Enforce the ADR-0007 invariant at the point of use — every other tailnet-TCP dial in the
    // codebase does. Even though `tailscale status` should only ever report 100.64.0.0/10 CGNAT
    // addresses, we do not TRUST that: a tampered/spoofed status output must not turn the probe
    // below (a bare `createConnection`, which would otherwise resolve a hostname or dial a LAN /
    // link-local / metadata address) into an off-tailnet connectivity oracle. Drop anything that
    // is not a literal in-range IPv4.
    try {
      assertTailscaleRange(ip);
    } catch {
      continue;
    }
    const binding = storageBindings[ip];
    tailnet.push({
      id: ip,
      kind: 'tailscale',
      // Provisional: anything the user has bound to a host is storage by definition. Everything
      // else starts as `daemon` and is demoted below if the probe finds nothing listening — a
      // machine that could run a daemon but doesn't yet is still a daemon-role device you might
      // set up, not a storage device.
      role: binding !== undefined ? 'storage' : 'daemon',
      ...(binding !== undefined ? { via: binding } : {}),
      hostname: peer.HostName ?? ip,
      os,
      host: ip,
      port,
      online: true,
      isThisDevice: false,
      hasDaemon: false,
      hasToken: false,
    });
  }

  // Probe presence + token in parallel: local over its own socket, peers over TCP.
  await Promise.all([
    portOpen('127.0.0.1', port, 1_200).then((open) => {
      // A local daemon binds a unix socket / named pipe, not this TCP port, so a positive here is
      // only a weak hint; the real signal is whether `bridge.connect()` succeeds. Leave hasDaemon
      // as "unknown-but-selectable" — local is always offered regardless.
      local.hasDaemon = open;
    }),
    ...tailnet.map(async (d) => {
      if (d.host === undefined || d.port === undefined) return;
      const [open, token] = await Promise.all([
        portOpen(d.host, d.port, 1_500),
        tokenFor(d.host, d.port),
      ]);
      d.hasDaemon = open;
      d.hasToken = token !== undefined;
    }),
  ]);

  // A peer that could run a daemon but has nothing listening is offered as a STORAGE device: it is
  // still a device you may want to sync, just one that needs a host to reach it. That is exactly
  // the NAS case — the DS220j has far too little RAM to run the daemon itself, so "no daemon here"
  // is its permanent, correct state rather than a setup step that is still pending.
  for (const d of tailnet) {
    if (!d.hasDaemon && d.via === undefined) d.role = 'storage';
  }

  // This device first, then devices you can drive right now, then ones needing setup.
  const rank = (d: DeviceCandidate): number => {
    if (d.isThisDevice) return 0;
    if (d.hasDaemon) return 1;
    return d.via !== undefined ? 2 : 3;
  };
  // Not a machine — the account itself. Always present, always first: every row below it answers
  // "which host do I reach", and this one answers a different question. `kind`/`online`/`hasDaemon`
  // are unused for this role (`DeviceSwitcher` never dials it) but stay populated with harmless
  // values rather than `as any`-ing the type just for this one entry.
  const account: DeviceCandidate = {
    id: SCRAMBLE_CLOUD_DEVICE_ID,
    kind: 'local',
    role: 'account',
    hostname: 'Scramble Cloud',
    online: true,
    isThisDevice: false,
    hasDaemon: false,
    hasToken: false,
  };

  return [
    account,
    ...[local, ...tailnet].sort((a, b) => rank(a) - rank(b) || a.hostname.localeCompare(b.hostname)),
  ];
}
