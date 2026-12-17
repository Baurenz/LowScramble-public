/**
 * Is the connection the daemon is about to upload over one a person pays for by the gigabyte?
 *
 * A machine backup can push tens of GB in a night. On a phone's hotspot that is somebody's data
 * plan (a laptop tethered to an iPhone over USB while its backup login was about to be
 * restored, and nothing in the product knew). This module answers one question — `metered`,
 * `unmetered` or `unknown` — and nothing else. What to DO about the answer is `networkGate.ts`
 * in the daemon.
 *
 * Everything that decides is pure and takes the raw text a probe produced, so the classification
 * is tested without a network. The probe itself (`createNetworkCostProbe`) only runs fixed
 * commands with a timeout and hands their stdout to the parsers.
 *
 * `unknown` is a real answer and means "go". A probe that cannot run (no PowerShell, no
 * NetworkManager on a headless server) must never be able to stop a backup; the only way to stop
 * one is positive evidence that the link is metered.
 */

export type NetworkCostKind = 'metered' | 'unmetered' | 'unknown';

/** What produced the verdict — shown to the user so "why is it waiting?" has an answer. */
export type NetworkCostSource =
  /** Windows' own connection cost (Settings → "Metered connection", or a cellular/Fixed profile). */
  | 'windows-cost'
  /** NetworkManager's `GENERAL.METERED` (`yes` / `guess-yes`). */
  | 'networkmanager'
  /** Looks like a phone tether: adapter name or the iOS Personal Hotspot gateway. */
  | 'tether-heuristic'
  /** The user listed this network as metered / unmetered in the device settings. */
  | 'user-override'
  /** Nothing could be read. */
  | 'none';

export interface NetworkCost {
  kind: NetworkCostKind;
  source: NetworkCostSource;
  /** The network's own name (SSID, "Phone Hotspot"), when the OS gave one. */
  network?: string;
  /** The adapter's description, when known. A person reads this, nothing matches on it but the heuristic. */
  adapter?: string;
  /** One sentence for the log and the card. Never contains anything secret: only OS network names. */
  detail: string;
  /** Epoch ms of the reading. */
  observedAt: number;
}

/** User-maintained overrides, matched case-insensitively on the network name. */
export interface NetworkOverrides {
  meteredNetworks?: readonly string[];
  unmeteredNetworks?: readonly string[];
}

/** The gateway an iPhone's Personal Hotspot hands out, over USB, Wi-Fi and Bluetooth alike. */
export const IOS_HOTSPOT_GATEWAY = '172.20.10.1';

/** Adapter descriptions that are a phone or a modem, not a LAN. Conservative on purpose. */
const TETHER_ADAPTER_RE =
  /apple mobile device ethernet|remote ndis|\brndis\b|mobile broadband|\bwwan\b|\bcellular\b|\blte\b|samsung mobile|android/i;

/**
 * A name as the OS reports it, made safe to show and to compare: control and bidi/format characters
 * removed (an SSID can carry a right-to-left override that makes a label read as another name),
 * trimmed, capped. NOT lower-cased — it is also what the person sees.
 */
export function cleanName(name: string | undefined): string | undefined {
  const cleaned = (name ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 200);
  return cleaned === '' ? undefined : cleaned;
}

/** Matching key: NFKC (a Kelvin sign is a K), no invisible characters, one space, lower case. */
function norm(name: string | undefined): string {
  return (cleanName(name) ?? '').normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
}

function listed(list: readonly string[] | undefined, ...names: (string | undefined)[]): boolean {
  if (list === undefined || list.length === 0) return false;
  const wanted = new Set(list.map(norm));
  return names.some((n) => n !== undefined && n.trim() !== '' && wanted.has(norm(n)));
}

/**
 * Does this adapter or gateway look like a phone's tether?
 *
 * Windows does not mark an iPhone's USB link as metered by itself (verified on a Windows laptop,
 * 2026-12-14: profile `Ethernet 9`, "Apple Mobile Device Ethernet", cost `Unrestricted`), which is exactly
 * why the cost flag alone is not enough.
 */
export function looksLikeTether(input: { adapter?: string | undefined; gateway?: string | undefined }): boolean {
  if (input.gateway?.trim() === IOS_HOTSPOT_GATEWAY) return true;
  return input.adapter !== undefined && TETHER_ADAPTER_RE.test(input.adapter);
}

/** Overrides first: they are the user's word and outrank anything the OS or a heuristic says. */
function applyOverrides(
  overrides: NetworkOverrides | undefined,
  observedAt: number,
  names: { network?: string | undefined; profile?: string | undefined },
  adapter: string | undefined,
): NetworkCost | undefined {
  const base = {
    source: 'user-override' as const,
    ...(names.network !== undefined ? { network: names.network } : {}),
    ...(adapter !== undefined ? { adapter } : {}),
    observedAt,
  };
  // A name on both lists is a contradiction; the safe reading is the one that spends less.
  if (listed(overrides?.meteredNetworks, names.network, names.profile)) {
    return { ...base, kind: 'metered', detail: 'This network is on your metered list.' };
  }
  if (listed(overrides?.unmeteredNetworks, names.network, names.profile)) {
    return { ...base, kind: 'unmetered', detail: 'This network is on your never-metered list.' };
  }
  return undefined;
}

// ── Windows ──────────────────────────────────────────────────────────────────────────────────────

/**
 * The one script the Windows probe runs. Fixed text, no interpolation: nothing a network or a
 * config file says can reach a PowerShell command line.
 *
 * `GetInternetConnectionProfile()` is the connection Windows itself would route internet traffic
 * over — the right question, since the backup goes wherever the default route goes. `Get-NetAdapter`
 * then names the adapter, which the cost flag does not (a USB iPhone is "Ethernet 9" to WinRT).
 */
export const WINDOWS_COST_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
try {
  [void][Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]
  $p = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
  if ($null -eq $p) { '{"online":false}'; exit 0 }
  $c = $p.GetConnectionCost()
  $guid = '{' + $p.NetworkAdapter.NetworkAdapterId.ToString() + '}'
  $a = Get-NetAdapter | Where-Object { $_.InterfaceGuid -eq $guid } | Select-Object -First 1
  $gw = ''
  $net = ''
  if ($null -ne $a) {
    $cfg = Get-NetIPConfiguration -InterfaceIndex $a.ifIndex -ErrorAction SilentlyContinue
    if ($cfg -and $cfg.IPv4DefaultGateway) { $gw = [string]$cfg.IPv4DefaultGateway.NextHop }
    $np = Get-NetConnectionProfile -InterfaceIndex $a.ifIndex -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($np) { $net = [string]$np.Name }
  }
  [pscustomobject]@{
    online = $true
    profile = [string]$p.ProfileName
    network = $net
    cost = [string]$c.NetworkCostType
    roaming = [bool]$c.Roaming
    overLimit = [bool]$c.OverDataLimit
    approaching = [bool]$c.ApproachingDataLimit
    adapter = if ($null -ne $a) { [string]$a.InterfaceDescription } else { '' }
    gateway = $gw
  } | ConvertTo-Json -Compress
} catch {
  ('{"error":' + (ConvertTo-Json -Compress ([string]$_.Exception.Message)) + '}')
}
`;

/** What the Windows script prints. Every field optional: a parser must survive a half answer. */
interface WindowsCostRaw {
  online?: boolean;
  profile?: string;
  network?: string;
  cost?: string;
  roaming?: boolean;
  overLimit?: boolean;
  approaching?: boolean;
  adapter?: string;
  gateway?: string;
  error?: string;
}

function unknownCost(detail: string, observedAt: number): NetworkCost {
  return { kind: 'unknown', source: 'none', detail, observedAt };
}

/** Classify the Windows probe's stdout. Pure. */
export function classifyWindowsCost(
  stdout: string,
  observedAt: number,
  overrides?: NetworkOverrides,
): NetworkCost {
  // The script prints one JSON line; PowerShell may add noise lines (progress, CLIXML) around it.
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith('{') && l.endsWith('}'));
  if (line === undefined) return unknownCost('The network cost could not be read (no answer).', observedAt);
  let raw: WindowsCostRaw;
  try {
    raw = JSON.parse(line) as WindowsCostRaw;
  } catch {
    return unknownCost('The network cost could not be read (unreadable answer).', observedAt);
  }
  if (raw.error !== undefined) return unknownCost('The network cost could not be read.', observedAt);
  if (raw.online === false) return unknownCost('No internet connection at the moment.', observedAt);

  const network = cleanName(raw.network) ?? cleanName(raw.profile);
  const adapter = cleanName(raw.adapter);
  const common = {
    ...(network !== undefined ? { network } : {}),
    ...(adapter !== undefined ? { adapter } : {}),
    observedAt,
  };

  const overridden = applyOverrides(overrides, observedAt, { network: raw.network, profile: raw.profile }, adapter);
  if (overridden !== undefined) return overridden;

  const cost = (raw.cost ?? '').trim();
  if (cost === 'Fixed' || cost === 'Variable') {
    return {
      ...common,
      kind: 'metered',
      source: 'windows-cost',
      detail: `Windows marks this connection as metered (${cost.toLowerCase()} cost).`,
    };
  }
  if (raw.roaming === true || raw.overLimit === true) {
    return {
      ...common,
      kind: 'metered',
      source: 'windows-cost',
      detail: raw.overLimit === true ? 'This connection is over its data limit.' : 'This connection is roaming.',
    };
  }
  if (looksLikeTether({ adapter, gateway: raw.gateway })) {
    return {
      ...common,
      kind: 'metered',
      source: 'tether-heuristic',
      detail: 'This looks like a phone connection (hotspot or USB tether), which Windows has not marked as metered.',
    };
  }
  return { ...common, kind: 'unmetered', source: 'windows-cost', detail: 'Windows treats this connection as unlimited.' };
}

// ── Linux / macOS ────────────────────────────────────────────────────────────────────────────────

/** `ip -o route show default` → the default route's device and gateway. */
export function parseDefaultRoute(text: string): { device?: string; gateway?: string } | undefined {
  for (const line of text.split(/\r?\n/)) {
    const rawDevice = /\bdev\s+(\S+)/.exec(line)?.[1];
    // An interface name is passed on to `nmcli` as an argument: one that starts with "-" would be an option.
    const device = rawDevice !== undefined && /^[A-Za-z0-9_.:@][A-Za-z0-9_.:@-]{0,31}$/.test(rawDevice) ? rawDevice : undefined;
    const gateway = /\bvia\s+(\S+)/.exec(line)?.[1];
    if (device !== undefined || gateway !== undefined) {
      return { ...(device !== undefined ? { device } : {}), ...(gateway !== undefined ? { gateway } : {}) };
    }
  }
  return undefined;
}

/** macOS `route -n get default` → interface and gateway. */
export function parseMacDefaultRoute(text: string): { device?: string; gateway?: string } | undefined {
  const device = /^\s*interface:\s*(\S+)/m.exec(text)?.[1];
  const gateway = /^\s*gateway:\s*(\S+)/m.exec(text)?.[1];
  if (device === undefined && gateway === undefined) return undefined;
  return { ...(device !== undefined ? { device } : {}), ...(gateway !== undefined ? { gateway } : {}) };
}

/** nmcli prints `yes`, `no`, `guess-yes`, `guess-no` or `unknown` for `GENERAL.METERED`. */
export function parseNmcliMetered(text: string): 'yes' | 'no' | 'unknown' {
  const v = text.trim().split(/\r?\n/)[0]?.trim().toLowerCase().replace(/\s*\(.*\)$/, '') ?? '';
  if (v === 'yes' || v === 'guess-yes') return 'yes';
  if (v === 'no' || v === 'guess-no') return 'no';
  return 'unknown';
}

/** Classify a POSIX reading. Pure. */
export function classifyPosixCost(
  input: {
    route?: { device?: string; gateway?: string } | undefined;
    nmMetered?: 'yes' | 'no' | 'unknown' | undefined;
    nmName?: string | undefined;
  },
  observedAt: number,
  overrides?: NetworkOverrides,
): NetworkCost {
  if (input.route === undefined) return unknownCost('No default route — nothing to measure.', observedAt);
  // The connection's own name, and nothing else: falling back to the interface ("wlan0") would let
  // "trust this network" mean "trust every Wi-Fi this machine will ever join".
  const network = cleanName(input.nmName);
  const common = {
    ...(network !== undefined ? { network } : {}),
    ...(input.route.device !== undefined ? { adapter: input.route.device } : {}),
    observedAt,
  };
  const overridden = applyOverrides(overrides, observedAt, { network }, input.route.device);
  if (overridden !== undefined) return overridden;
  if (input.nmMetered === 'yes') {
    return { ...common, kind: 'metered', source: 'networkmanager', detail: 'NetworkManager marks this connection as metered.' };
  }
  if (looksLikeTether({ gateway: input.route.gateway })) {
    return {
      ...common,
      kind: 'metered',
      source: 'tether-heuristic',
      detail: 'This looks like a phone hotspot (iOS Personal Hotspot gateway).',
    };
  }
  if (input.nmMetered === 'no') {
    return { ...common, kind: 'unmetered', source: 'networkmanager', detail: 'NetworkManager treats this connection as unlimited.' };
  }
  return unknownCost('This system cannot tell whether the connection is metered; treating it as unlimited.', observedAt);
}

// ── the probe ────────────────────────────────────────────────────────────────────────────────────

/** Runs one fixed command and returns its stdout, or throws. Injected so tests never spawn. */
export type CommandRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;

export interface NetworkCostProbeOptions {
  platform: NodeJS.Platform;
  run: CommandRunner;
  now?: () => number;
  /** Per-command timeout. PowerShell needs about a second to start, so the default is generous. */
  timeoutMs?: number;
  /** Read each call, so a settings change applies without a restart. */
  overrides?: () => NetworkOverrides | undefined;
  /** `%SystemRoot%`, for the absolute PowerShell path. */
  systemRoot?: string;
}

export interface NetworkCostProbe {
  read(): Promise<NetworkCost>;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;

/** UTF-16LE base64, the encoding `powershell -EncodedCommand` wants. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function createNetworkCostProbe(options: NetworkCostProbeOptions): NetworkCostProbe {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const overrides = (): NetworkOverrides | undefined => options.overrides?.();

  async function windows(): Promise<NetworkCost> {
    // The absolute path: a `powershell.exe` found through PATH is whatever is first on it.
    const root = options.systemRoot ?? 'C:\\Windows';
    const exe = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const out = await options.run(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(WINDOWS_COST_SCRIPT)],
      timeoutMs,
    );
    return classifyWindowsCost(out, now(), overrides());
  }

  async function linux(): Promise<NetworkCost> {
    const route = parseDefaultRoute(await options.run('ip', ['-o', 'route', 'show', 'default'], timeoutMs));
    let nmMetered: 'yes' | 'no' | 'unknown' = 'unknown';
    let nmName: string | undefined;
    if (route?.device !== undefined) {
      try {
        nmMetered = parseNmcliMetered(
          await options.run('nmcli', ['-g', 'GENERAL.METERED', 'device', 'show', route.device], timeoutMs),
        );
        nmName =
          (await options.run('nmcli', ['-g', 'GENERAL.CONNECTION', 'device', 'show', route.device], timeoutMs)).trim() ||
          undefined;
      } catch {
        // No NetworkManager (a headless server): the gateway heuristic is all there is.
      }
    }
    return classifyPosixCost({ route, nmMetered, nmName }, now(), overrides());
  }

  async function mac(): Promise<NetworkCost> {
    const route = parseMacDefaultRoute(await options.run('/sbin/route', ['-n', 'get', 'default'], timeoutMs));
    return classifyPosixCost({ route }, now(), overrides());
  }

  return {
    async read(): Promise<NetworkCost> {
      try {
        if (options.platform === 'win32') return await windows();
        if (options.platform === 'linux') return await linux();
        if (options.platform === 'darwin') return await mac();
        return unknownCost('Network cost is not read on this platform.', now());
      } catch {
        // Deliberately silent about the cause: stderr of a probe is not evidence of anything.
        return unknownCost('The network cost could not be read.', now());
      }
    },
  };
}
