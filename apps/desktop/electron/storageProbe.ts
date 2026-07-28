/**
 * Find, without asking, which daemon device can actually reach a storage device.
 *
 * ## Why this exists
 *
 * A storage device (the NAS) cannot run the daemon, so it is driven *through* a host that mounts
 * it. The first cut of this made the user pick that host and type the mount path. That was wrong,
 * and the reason is worth writing down: **the answer is not a preference, it is a fact about the
 * machines** — a mount either exists on a given host or it does not. There is exactly one correct
 * answer and the daemon can already see it (`fs.list`), so asking was asking the user to look
 * something up on our behalf.
 *
 * So: probe the daemons, take the first mount that is genuinely there, and only fall back to the
 * form when the guess-set comes up empty (an unusual mount point we could not have predicted).
 *
 * ## What counts as "found"
 *
 * A candidate qualifies only if `fs.list` says the path exists, is a directory, is readable, and
 * **is not empty**. The emptiness check is the one that matters in practice: on Linux the mount
 * *point* usually exists as a bare directory whether or not anything is mounted on it, so
 * `/mnt/nas` answering `fs.list` proves nothing. An unmounted `/mnt/nas` is an empty directory; a
 * mounted one has the shares in it. Binding to an unmounted mount point would point every folder
 * pair at a local disk that merely looks like the NAS — and then sync it.
 */
import {
  ControlClient,
  DEFAULT_TAILSCALE_PORT,
  controlSocketPath,
  type FsEntry,
} from '@lowscramble/ipc';
import type { DeviceCandidate, StorageBinding } from './bridge-api.js';

/**
 * Mount points to try, in order of how conventional they are.
 *
 * `{host}` expands to the storage device's hostname, lower-cased — `/mnt/lowrycloud` and friends
 * are what you get from following almost any NAS-mount tutorial. Deliberately a short list: this
 * runs against every daemon device, so each extra entry costs a round-trip per host, and a wrong
 * guess is worse than no guess. When none match, the user tells us the path once and we remember.
 */
const CANDIDATE_ROOTS: readonly string[] = [
  '/mnt/nas',
  '/mnt/{host}',
  '/media/nas',
  '/media/{host}',
  '/srv/nas',
  '/Volumes/{host}',
];

/** How long one host gets to answer before we move on. A sleeping peer must not stall the UI. */
const PROBE_TIMEOUT_MS = 4_000;

export interface StorageProbeResult {
  binding: StorageBinding;
  /** What was found there, so the GUI can say *why* it picked this — never a bare "trust me". */
  sample: string[];
}

function expand(template: string, hostname: string): string {
  return template.replace('{host}', hostname.toLowerCase().replace(/[^a-z0-9._-]/g, ''));
}

/** Race a promise against a timeout. A hung probe resolves to `undefined`, never rejects. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Ask one daemon whether `path` looks like a live mount.
 *
 * Returns the directory's first few entry names on success. `undefined` means "not here" for every
 * reason — missing, unreadable, empty, host unreachable, daemon refused. The caller only needs to
 * know whether to keep looking.
 */
async function probePath(
  client: ControlClient,
  path: string,
): Promise<string[] | undefined> {
  const res = await withTimeout(
    client.request<{ entries: FsEntry[] }>({ op: 'fs.list', path }),
    PROBE_TIMEOUT_MS,
  );
  if (res === undefined || !res.ok || res.data === undefined) return undefined;
  const entries = res.data.entries;
  // An empty directory is almost certainly an unmounted mount point — see the module docs.
  if (entries.length === 0) return undefined;
  return entries.slice(0, 4).map((e) => e.name);
}

/**
 * Try every daemon device against every candidate mount point and return the first real hit.
 *
 * Hosts are tried in the order given (the caller sorts this device first), and within a host the
 * candidates are tried in order, so the most conventional layout wins over an exotic one.
 * `undefined` means nothing matched and the caller should ask.
 */
export async function findStorageHost(
  storage: DeviceCandidate,
  hosts: readonly DeviceCandidate[],
  tokenFor: (host: string, port: number) => Promise<string | undefined>,
  /**
   * Injectable for tests — the same seam `BridgeSupervisor` uses for `fetchImpl`. Real callers
   * omit it; a test supplies a fake so the "empty directory means unmounted" decision (the one
   * that decides where folder pairs get pointed) can be exercised without a live daemon.
   */
  probe: (client: ControlClient, path: string) => Promise<string[] | undefined> = probePath,
): Promise<StorageProbeResult | undefined> {
  const paths = CANDIDATE_ROOTS.map((c) => expand(c, storage.hostname));

  for (const host of hosts) {
    if (host.role !== 'daemon') continue; // a NAS cannot be reached through another NAS
    const reached = await clientFor(host, tokenFor);
    if (reached === undefined) continue;
    for (const path of paths) {
      const sample = await probe(reached.client, path);
      if (sample === undefined) continue;
      return { binding: { ...reached.binding, rootPath: path }, sample };
    }
  }
  return undefined;
}

/**
 * Build a control client for one candidate host, or `undefined` if it cannot be asked.
 *
 * **This machine is a candidate like any other.** A desktop that also mounts the NAS is the most
 * likely setup of all, and it is reached over the local socket with **no token** — so it must not
 * be filtered out by the bearer-token rule, which ADR-0007 imposes on TCP only. Skipping local is
 * how auto-detection silently fails on exactly the case it exists to serve.
 */
async function clientFor(
  host: DeviceCandidate,
  tokenFor: (host: string, port: number) => Promise<string | undefined>,
): Promise<{ client: ControlClient; binding: Omit<StorageBinding, 'rootPath'> } | undefined> {
  if (host.kind === 'local' || host.host === undefined) {
    return {
      client: new ControlClient({ target: controlSocketPath() }),
      binding: { host: 'local', port: host.port ?? DEFAULT_TAILSCALE_PORT },
    };
  }
  const port = host.port ?? DEFAULT_TAILSCALE_PORT;
  const token = await tokenFor(host.host, port);
  if (token === undefined) return undefined; // cannot ask without a token; not an error, just skip
  return {
    client: new ControlClient({ target: { kind: 'tcp', host: host.host, port }, token }),
    binding: { host: host.host, port },
  };
}
