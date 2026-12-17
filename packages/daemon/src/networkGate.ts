/**
 * "Do not upload over a metered connection unless the person said so" — the decisions, pure.
 *
 * `daemon.ts` owns the probe timer and the settings writes; this file owns the answers, so they
 * are tested without a network or a daemon (same split as `machineBackups.ts`).
 *
 * ## The rules, in the order they matter
 *
 *  1. **Only positive evidence stops a backup.** `unknown` (no PowerShell, a headless server with
 *     no NetworkManager) is a go. A broken probe must never be able to stop the restore points of
 *     an always-on server.
 *  2. **Metered → wait quietly, resume by itself** when an unlimited connection is back. Nothing is
 *     lost: a stopped restic keeps every pack it uploaded.
 *  3. **After 48 h without ever seeing an unlimited connection, ask** (`needsDecision`). A restore
 *     point that is days old is a risk the person should weigh against the data plan; waiting in
 *     silence for a week is the one outcome nobody wants.
 *  4. **The answer has a lifetime.** "Back up anyway" lasts 12 h and may carry a byte cap; "keep
 *     waiting" silences the question for 24 h. A standing "yes" would be a way to forget it is on.
 *  5. **The clock survives a restart.** The 48 h are measured from the last unmetered reading,
 *     persisted; on first sight while metered the clock starts then, never earlier — an empty
 *     file must not read as "metered for ever".
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AsyncQueue, writeFileAtomic } from '@lowscramble/core';
import type { network as coreNetwork } from '@lowscramble/core';
import type { MachineBackupHold, NetworkGateInfo } from '@lowscramble/ipc';

export const METERED_ASK_AFTER_MS = 48 * 60 * 60 * 1000;
export const METERED_ALLOW_MS = 12 * 60 * 60 * 1000;
export const METERED_WAIT_AGAIN_MS = 24 * 60 * 60 * 1000;
/** A cap below this is a typo, not a budget: restic's own metadata uploads exceed it. */
export const MIN_METERED_CAP_BYTES = 50 * 1024 * 1024;
/** Above this "capped" would be a lie; the person should choose "no limit" (absent) instead. */
export const MAX_METERED_CAP_BYTES = 1024 ** 4;

export type NetworkCost = coreNetwork.NetworkCost;

export interface NetworkGateState {
  /** Last reading that was not metered. `unknown` counts: the gate let it through. */
  lastUnmeteredAt?: number;
  /** Start of the current metered stretch. Cleared by any non-metered reading. */
  meteredSince?: number;
  allowance?: { grantedAt: number; expiresAt: number; capBytes?: number };
  snoozedUntil?: number;
  /**
   * Networks the person said are fine ("this hotspot has an unlimited plan"), matched by name.
   * Fed to the probe as `unmeteredNetworks`. Only `network.decide` writes it: device-local, and
   * deliberately not a `DeviceSettings` field, so no `settings.set` caller can widen it.
   */
  trustedNetworks?: string[];
}

export const MAX_TRUSTED_NETWORKS = 50;
const MAX_NETWORK_NAME = 200;

export type GateDecision =
  | { kind: 'go'; /** Present while a capped allowance is what lets the run through. */ capBytes?: number; viaAllowance: boolean }
  | { kind: 'hold'; hold: Extract<MachineBackupHold, { kind: 'metered' }> };

/** Fold one reading into the state. Pure; the caller persists the result. */
export function observeNetwork(state: NetworkGateState, cost: NetworkCost, now: number): NetworkGateState {
  // `unknown` is "the probe has nothing" (a 20 s timeout while restic loads the machine, a hotspot
  // that flaps, no default route). It lets a run through (`decideNetworkGate`) but it is NOT
  // evidence of an unlimited connection: counting it as one restarted the 48 h clock and wiped the
  // person's "back up anyway" on every blip, so the question never came and a run under an
  // allowance was stopped by the next metered reading.
  if (cost.kind === 'unknown') return state;
  if (cost.kind === 'unmetered') {
    // A new stretch of unlimited connection ends every answer the person gave about the last one.
    const { allowance: _a, snoozedUntil: _s, meteredSince: _m, ...rest } = state;
    void _a;
    void _s;
    void _m;
    return { ...rest, lastUnmeteredAt: now };
  }
  return state.meteredSince === undefined ? { ...state, meteredSince: now } : state;
}

function activeAllowance(state: NetworkGateState, now: number): NonNullable<NetworkGateState['allowance']> | undefined {
  const a = state.allowance;
  return a !== undefined && a.expiresAt > now ? a : undefined;
}

/** When the "no unlimited connection" clock started: the last good reading, else first sight. */
function referenceAt(state: NetworkGateState, now: number): number {
  return state.lastUnmeteredAt ?? state.meteredSince ?? now;
}

function needsDecision(state: NetworkGateState, now: number): boolean {
  if (activeAllowance(state, now) !== undefined) return false;
  if ((state.snoozedUntil ?? 0) > now) return false;
  return now - referenceAt(state, now) >= METERED_ASK_AFTER_MS;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** May an upload start (or go on) right now? */
export function decideNetworkGate(input: { cost: NetworkCost; state: NetworkGateState; now: number }): GateDecision {
  const { cost, state, now } = input;
  if (cost.kind !== 'metered') return { kind: 'go', viaAllowance: false };
  const allowance = activeAllowance(state, now);
  if (allowance !== undefined) {
    return { kind: 'go', viaAllowance: true, ...(allowance.capBytes !== undefined ? { capBytes: allowance.capBytes } : {}) };
  }
  return {
    kind: 'hold',
    hold: {
      kind: 'metered',
      since: iso(state.meteredSince ?? now),
      ...(cost.network !== undefined ? { network: cost.network } : {}),
      ...(cost.adapter !== undefined ? { adapter: cost.adapter } : {}),
      ...(state.lastUnmeteredAt !== undefined ? { lastUnmeteredAt: iso(state.lastUnmeteredAt) } : {}),
      needsDecision: needsDecision(state, now),
    },
  };
}

/** The wire form for `network.status` / `network.decide`. */
export function gateInfo(cost: NetworkCost, state: NetworkGateState, now: number): NetworkGateInfo {
  const allowance = activeAllowance(state, now);
  return {
    cost: { ...cost },
    ...(state.lastUnmeteredAt !== undefined ? { lastUnmeteredAt: iso(state.lastUnmeteredAt) } : {}),
    ...(state.meteredSince !== undefined && cost.kind === 'metered' ? { meteredSince: iso(state.meteredSince) } : {}),
    ...(allowance !== undefined
      ? {
          allowance: {
            grantedAt: iso(allowance.grantedAt),
            expiresAt: iso(allowance.expiresAt),
            ...(allowance.capBytes !== undefined ? { capBytes: allowance.capBytes } : {}),
          },
        }
      : {}),
    ...((state.snoozedUntil ?? 0) > now ? { snoozedUntil: iso(state.snoozedUntil!) } : {}),
    needsDecision: cost.kind === 'metered' && needsDecision(state, now),
  };
}

export type GateChoice = 'allow' | 'wait' | 'trust-network';

export class NetworkChoiceError extends Error {}

/** Apply the person's answer. `trust-network` adds the current network to the never-metered list. */
export function applyGateChoice(
  state: NetworkGateState,
  choice: { choice: GateChoice; capBytes?: number | undefined },
  now: number,
  /** The network the person is looking at — needed for `trust-network` only. */
  currentNetwork?: string,
): NetworkGateState {
  switch (choice.choice) {
    case 'allow': {
      const cap = choice.capBytes;
      if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < MIN_METERED_CAP_BYTES || cap > MAX_METERED_CAP_BYTES)) {
        throw new NetworkChoiceError(
          `capBytes must be a whole number between ${MIN_METERED_CAP_BYTES} and ${MAX_METERED_CAP_BYTES}`,
        );
      }
      return {
        ...state,
        allowance: { grantedAt: now, expiresAt: now + METERED_ALLOW_MS, ...(cap !== undefined ? { capBytes: cap } : {}) },
      };
    }
    case 'wait': {
      const { allowance: _a, ...rest } = state;
      void _a;
      return { ...rest, snoozedUntil: now + METERED_WAIT_AGAIN_MS };
    }
    case 'trust-network': {
      const name = currentNetwork?.trim();
      if (name === undefined || name === '' || name.length > MAX_NETWORK_NAME) {
        throw new NetworkChoiceError('this network has no name the daemon can remember');
      }
      const have = state.trustedNetworks ?? [];
      if (have.some((n) => n.toLowerCase() === name.toLowerCase())) return state;
      if (have.length >= MAX_TRUSTED_NETWORKS) {
        throw new NetworkChoiceError('the list of trusted networks is full');
      }
      return { ...state, trustedNetworks: [...have, name] };
    }
    default: {
      const exhaustive: never = choice.choice;
      throw new NetworkChoiceError(`unknown choice ${String(exhaustive)}`);
    }
  }
}

/** A capped allowance that has been spent is over: the hold is back, and nobody is nagged for a day. */
export function endAllowanceAfterCap(state: NetworkGateState, now: number): NetworkGateState {
  const { allowance: _a, ...rest } = state;
  void _a;
  return { ...rest, snoozedUntil: now + METERED_WAIT_AGAIN_MS };
}

/** Persist when something the person or a restart could notice changed — not on every 5-minute reading. */
export function needsPersist(before: NetworkGateState, after: NetworkGateState): boolean {
  const { lastUnmeteredAt: a, ...restA } = before;
  const { lastUnmeteredAt: b, ...restB } = after;
  if (JSON.stringify(restA) !== JSON.stringify(restB)) return true;
  return a === undefined || b === undefined ? a !== b : b - a >= 30 * 60 * 1000;
}

/**
 * Has a capped run spent its cap? `startRemainingBytes` and `remainingBytes` are the ACCOUNT's own
 * allowance figure at the start of the run and now. It is account-wide — another device's upload
 * counts too — which errs on the side of stopping, the right way to be wrong over a data plan.
 */
export function capReached(input: { capBytes: number; startRemainingBytes: number; remainingBytes: number }): boolean {
  return input.startRemainingBytes - input.remainingBytes >= input.capBytes;
}

// ── persistence ──────────────────────────────────────────────────────────────────────────────────

const FILE = 'network-gate.json';
const VERSION = 1;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Read what is on disk, tolerating anything: a damaged file means "start over", never a crash. */
export function parseGateState(raw: unknown): NetworkGateState {
  if (!isRecord(raw) || raw['version'] !== VERSION) return {};
  const out: NetworkGateState = {};
  const last = num(raw['lastUnmeteredAt']);
  const since = num(raw['meteredSince']);
  const snooze = num(raw['snoozedUntil']);
  if (last !== undefined) out.lastUnmeteredAt = last;
  if (since !== undefined) out.meteredSince = since;
  if (snooze !== undefined) out.snoozedUntil = snooze;
  const trusted = raw['trustedNetworks'];
  if (Array.isArray(trusted)) {
    const names = trusted
      .filter((n): n is string => typeof n === 'string' && n.trim() !== '' && n.length <= MAX_NETWORK_NAME)
      .slice(0, MAX_TRUSTED_NETWORKS);
    if (names.length > 0) out.trustedNetworks = names;
  }
  const a = raw['allowance'];
  if (isRecord(a)) {
    const grantedAt = num(a['grantedAt']);
    const expiresAt = num(a['expiresAt']);
    const cap = num(a['capBytes']);
    if (grantedAt !== undefined && expiresAt !== undefined) {
      out.allowance = { grantedAt, expiresAt, ...(cap !== undefined ? { capBytes: cap } : {}) };
    }
  }
  return out;
}

export class NetworkGateStore {
  readonly #path: string;
  readonly #queue = new AsyncQueue();
  #state: NetworkGateState = {};

  constructor(root: string) {
    this.#path = join(root, FILE);
  }

  get state(): NetworkGateState {
    return this.#state;
  }

  /** Update the in-memory state without a write (a refreshed timestamp is not worth a disk write). */
  setMemory(next: NetworkGateState): void {
    this.#state = next;
  }

  async load(): Promise<void> {
    try {
      this.#state = parseGateState(JSON.parse(await readFile(this.#path, 'utf8')) as unknown);
    } catch {
      this.#state = {};
    }
  }

  /** Replace the state and write it. A failed write is returned, not thrown: the answer still holds in memory. */
  async set(next: NetworkGateState): Promise<Error | undefined> {
    this.#state = next;
    try {
      await this.#queue.run(() => writeFileAtomic(this.#path, `${JSON.stringify({ version: VERSION, ...next })}\n`, { mode: 0o600 }));
      return undefined;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }
}
