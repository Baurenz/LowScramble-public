/**
 * `settings.get` resolves with `{ device: unknown; global: unknown }` — the contract deliberately
 * refuses to hand the renderer a `DeviceSettings` type, because that type lives in
 * `@lowscramble/core` (a Node package the renderer must never import) and because the daemon may
 * be a different version than this GUI.
 *
 * So we read it structurally: pick out only the fields the Settings screen actually shows, and
 * treat anything missing or mistyped as "not reported" rather than crashing a screen over it.
 */

export interface ReadDeviceSettings {
  deviceName?: string;
  bandwidthKiBps?: number;
  autoSyncEnabled?: boolean;
  launchAtLogin?: boolean;
  /** Fraction of the daily upload cap a planned run may reach. The "size of a day" slider. */
  quotaCeilingFraction?: number;
  /** Read-only here: `DeviceSettingsPatch` cannot express these, so they are daemon-side config. */
  rclonePath?: string;
  scrambleCliPath?: string;
  resticPath?: string;
}

export interface ReadGlobalSettings {
  syncIntervalSeconds?: number;
  bandwidthKiBps?: number;
  vaultCount?: number;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function readDeviceSettings(raw: unknown): ReadDeviceSettings {
  const source = obj(raw);
  if (source === undefined) return {};
  const deviceName = str(source['deviceName']);
  const bandwidthKiBps = num(source['bandwidthKiBps']);
  const autoSyncEnabled = bool(source['autoSyncEnabled']);
  const launchAtLogin = bool(source['launchAtLogin']);
  const quotaCeilingFraction = num(source['quotaCeilingFraction']);
  const rclonePath = str(source['rclonePath']);
  const scrambleCliPath = str(source['scrambleCliPath']);
  const resticPath = str(source['resticPath']);
  return {
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(bandwidthKiBps !== undefined ? { bandwidthKiBps } : {}),
    ...(autoSyncEnabled !== undefined ? { autoSyncEnabled } : {}),
    ...(launchAtLogin !== undefined ? { launchAtLogin } : {}),
    ...(quotaCeilingFraction !== undefined ? { quotaCeilingFraction } : {}),
    ...(rclonePath !== undefined ? { rclonePath } : {}),
    ...(scrambleCliPath !== undefined ? { scrambleCliPath } : {}),
    ...(resticPath !== undefined ? { resticPath } : {}),
  };
}

export function readGlobalSettings(raw: unknown): ReadGlobalSettings {
  const source = obj(raw);
  if (source === undefined) return {};
  const defaults = obj(source['defaults']) ?? {};
  const syncIntervalSeconds = num(defaults['syncIntervalSeconds']);
  const bandwidthKiBps = num(defaults['bandwidthKiBps']);
  const vaults = source['vaults'];
  const vaultCount = Array.isArray(vaults) ? vaults.length : undefined;
  return {
    ...(syncIntervalSeconds !== undefined ? { syncIntervalSeconds } : {}),
    ...(bandwidthKiBps !== undefined ? { bandwidthKiBps } : {}),
    ...(vaultCount !== undefined ? { vaultCount } : {}),
  };
}
