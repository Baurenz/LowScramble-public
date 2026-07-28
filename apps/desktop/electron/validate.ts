import type { CryptOptions, VaultEncryption, VaultMode } from '@lowscramble/core';
import type { DeviceSettingsPatch, FolderPatch, QuotaChoice, VaultPatch } from '@lowscramble/ipc';

/**
 * Argument validation for everything arriving from the renderer.
 *
 * The preload bridge already restricts *which* operations exist; this restricts what may be inside
 * them. Nothing reaches a `ControlRequest` without passing through here, because the daemon is a
 * privileged process and the renderer is the only untrusted surface in the app.
 */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const MAX_STRING = 8192;
/** Ids are daemon-generated UUIDs; accept a conservative superset, reject anything exotic. */
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function str(value: unknown, name: string, max = MAX_STRING): string {
  if (typeof value !== 'string') throw new ValidationError(`${name} must be a string`);
  if (value.length === 0) throw new ValidationError(`${name} must not be empty`);
  if (value.length > max) throw new ValidationError(`${name} is too long`);
  if (value.includes('\u0000')) throw new ValidationError(`${name} must not contain NUL`);
  return value;
}

export function optStr(value: unknown, name: string, max = MAX_STRING): string | undefined {
  if (value === undefined) return undefined;
  return str(value, name, max);
}

export function id(value: unknown, name: string): string {
  const s = str(value, name, 128);
  if (!ID_RE.test(s)) throw new ValidationError(`${name} is not a valid identifier`);
  return s;
}

export function optId(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return id(value, name);
}

export function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new ValidationError(`${name} must be a boolean`);
  return value;
}

export function optBool(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  return bool(value, name);
}

export function int(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ValidationError(`${name} must be an integer`);
  }
  if (value < min || value > max) throw new ValidationError(`${name} is out of range`);
  return value;
}

export function optInt(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  return int(value, name, min, max);
}

export function strArray(value: unknown, name: string, maxItems = 512): string[] {
  if (!Array.isArray(value)) throw new ValidationError(`${name} must be an array`);
  if (value.length > maxItems) throw new ValidationError(`${name} has too many entries`);
  return value.map((entry, i) => str(entry, `${name}[${i}]`, 1024));
}

export function optStrArray(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  return strArray(value, name);
}

export function vaultMode(value: unknown, name: string): VaultMode {
  if (value !== 'sync' && value !== 'backup') throw new ValidationError(`${name} must be "sync" or "backup"`);
  return value;
}

export function optVaultMode(value: unknown, name: string): VaultMode | undefined {
  if (value === undefined) return undefined;
  return vaultMode(value, name);
}

/** ADR-0014. Absent means the default (`scramble`); the daemon, not this layer, applies it. */
export function optVaultEncryption(value: unknown, name: string): VaultEncryption | undefined {
  if (value === undefined) return undefined;
  if (value !== 'scramble' && value !== 'passphrase') {
    throw new ValidationError(`${name} must be "scramble" or "passphrase"`);
  }
  return value;
}

export function keepSide(value: unknown, name: string): 'local' | 'remote' {
  if (value !== 'local' && value !== 'remote') throw new ValidationError(`${name} must be "local" or "remote"`);
  return value;
}

export function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * A filesystem path as typed by the user for `fs.list` / `folder.add`. Kept deliberately permissive
 * about *shape* (the daemon owns the real policy — it may live on a different OS entirely) but
 * strict about the things that are never legitimate over an IPC boundary.
 */
export function fsPath(value: unknown, name: string): string {
  const s = str(value, name, 4096);
  if (/[\u0000-\u001f]/.test(s)) throw new ValidationError(`${name} must not contain control characters`);
  return s;
}

export function cryptOptions(value: unknown, name: string): Partial<CryptOptions> | undefined {
  if (value === undefined) return undefined;
  const obj = record(value, name);
  const out: Partial<CryptOptions> = {};
  const fne = obj['filenameEncryption'];
  if (fne !== undefined) {
    if (fne !== 'standard' && fne !== 'obfuscate' && fne !== 'off') {
      throw new ValidationError(`${name}.filenameEncryption is invalid`);
    }
    out.filenameEncryption = fne;
  }
  const dne = obj['directoryNameEncryption'];
  if (dne !== undefined) out.directoryNameEncryption = bool(dne, `${name}.directoryNameEncryption`);
  return out;
}

export function vaultPatch(value: unknown, name: string): VaultPatch {
  const obj = record(value, name);
  const patchName = optStr(obj['name'], `${name}.name`, 256);
  const mode = optVaultMode(obj['defaultMode'], `${name}.defaultMode`);
  const interval = optInt(obj['scheduleIntervalSeconds'], `${name}.scheduleIntervalSeconds`, 0, 86_400 * 30);
  return {
    ...(patchName !== undefined ? { name: patchName } : {}),
    ...(mode !== undefined ? { defaultMode: mode } : {}),
    ...(interval !== undefined ? { scheduleIntervalSeconds: interval } : {}),
  };
}

export function folderPatch(value: unknown, name: string): FolderPatch {
  const obj = record(value, name);
  const mode = optVaultMode(obj['mode'], `${name}.mode`);
  const enabled = optBool(obj['enabled'], `${name}.enabled`);
  const excludes = optStrArray(obj['excludes'], `${name}.excludes`);
  const remoteSubpath = obj['remoteSubpath'] === undefined ? undefined : fsPath(obj['remoteSubpath'], `${name}.remoteSubpath`);
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(remoteSubpath !== undefined ? { remoteSubpath } : {}),
  };
}

export function deviceSettingsPatch(value: unknown, name: string): DeviceSettingsPatch {
  const obj = record(value, name);
  const deviceName = optStr(obj['deviceName'], `${name}.deviceName`, 128);
  const autoSyncEnabled = optBool(obj['autoSyncEnabled'], `${name}.autoSyncEnabled`);
  const launchAtLogin = optBool(obj['launchAtLogin'], `${name}.launchAtLogin`);
  const rawBandwidth = obj['bandwidthKiBps'];
  let bandwidthKiBps: number | null | undefined;
  if (rawBandwidth === null) bandwidthKiBps = null;
  else if (rawBandwidth !== undefined) bandwidthKiBps = int(rawBandwidth, `${name}.bandwidthKiBps`, 0, 10_000_000);
  return {
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(bandwidthKiBps !== undefined ? { bandwidthKiBps } : {}),
    ...(autoSyncEnabled !== undefined ? { autoSyncEnabled } : {}),
    ...(launchAtLogin !== undefined ? { launchAtLogin } : {}),
  };
}

const QUOTA_CHOICES: readonly QuotaChoice[] = ['wait', 'today-only', 'daily', 'dismiss'];

/**
 * Shape-check a quota decision.
 *
 * Only that it is one of the four the protocol defines — whether *this* folder may take *this*
 * choice is the daemon's call, made against the same `choices` array it advertised. Deciding that
 * here would put the rule in two places and let them drift.
 */
export function quotaChoice(value: unknown): QuotaChoice {
  if (typeof value !== 'string' || !QUOTA_CHOICES.includes(value as QuotaChoice)) {
    throw new ValidationError(`choice must be one of: ${QUOTA_CHOICES.join(', ')}`);
  }
  return value as QuotaChoice;
}
