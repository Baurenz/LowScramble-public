import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertTailscaleRange } from '@lowscramble/ipc';
import type { MachineAlertInput } from './alerts.js';
import type { LoggerLike } from './logging.js';
import { nullLogger } from './logging.js';

/**
 * The daemon's half of central monitoring: "I am alive, and this is what I can see".
 *
 * Why push instead of the monitor polling each daemon: a daemon behind a laptop lid or a NAT is
 * reachable by nobody, but it can always dial OUT to the monitor over the tailnet. And silence is
 * itself the signal — the monitor (`hub.ts`) mails when a machine's heartbeat stops, which is the
 * one failure a machine can never report about itself (it is off, asleep, or crashed).
 *
 * A machine NEVER sends mail. It holds no mail key at all: the only secret here is a per-machine
 * bearer token that lets it say "I am <name>" to the monitor, and nothing else.
 *
 * Configuration: `<configRoot>/heartbeat.json`
 *   { "targets": [ { "url": "http://100.x.y.z:47434/v1/heartbeat", "token": "<64 hex>" }, … ] }
 * More than one target = a primary and a standby monitor. Absent file ⇒ the reporter is off.
 */

export const HEARTBEAT_CONFIG_FILE = 'heartbeat.json';
export const HEARTBEAT_PATH = '/v1/heartbeat';
export const DEFAULT_MONITOR_PORT = 47434;
/** Heartbeats are small (a few machines); anything bigger is not one. */
export const MAX_HEARTBEAT_BYTES = 256 * 1024;
/**
 * A token is exactly what `openssl rand -hex 32` prints. Length alone let a placeholder such as
 * "SAME-TOKENS-AS-THE-PRIMARY" pass, and the example files ship publicly.
 */
export const TOKEN_RE = /^[0-9a-f]{64}$/;
export const TOKEN_HELP = '64 hex characters — generate one with: openssl rand -hex 32';
/** More machines than this in one heartbeat is not a real daemon (sender truncates, receiver refuses). */
export const MAX_MACHINES_PER_HEARTBEAT = 32;

export interface Heartbeat {
  v: 1;
  /** Informational only — the monitor names a machine by the token it presented, never by this. */
  host: string;
  platform: string;
  daemonVersion: string;
  /** ISO time on the sender's clock. Informational: the monitor trusts its OWN clock for "last seen". */
  sentAt: string;
  loggedIn: boolean | 'unknown';
  bridgeCondition: string;
  machines: MachineAlertInput[];
}

export interface HeartbeatTarget {
  url: string;
  token: string;
}

/**
 * Where a token may be sent. Plain HTTP only to a tailnet address (WireGuard already encrypts it)
 * or loopback; anything else must be https. The point: a typo in `heartbeat.json` must not put a
 * bearer token on a coffee-shop wifi in clear text.
 */
export function validateTargetUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`heartbeat target "${raw}" is not a URL`);
  }
  if (url.username !== '' || url.password !== '') throw new Error('heartbeat target must not embed credentials');
  if (url.protocol === 'https:') return url;
  if (url.protocol !== 'http:') throw new Error(`heartbeat target must be http(s), got "${url.protocol}"`);
  const host = url.hostname;
  if (host === '127.0.0.1' || host === '[::1]' || host === 'localhost') return url;
  try {
    assertTailscaleRange(host);
  } catch {
    throw new Error(
      `heartbeat target "${raw}": plain http is only allowed to a Tailscale address (100.64.0.0/10) or loopback — use https otherwise`,
    );
  }
  return url;
}

/** Parses `heartbeat.json`. Returns the valid targets; throws on an invalid one so a typo is loud. */
export function parseHeartbeatConfig(text: string): HeartbeatTarget[] {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null) throw new Error('heartbeat.json must be an object');
  const targets = (raw as { targets?: unknown }).targets;
  if (!Array.isArray(targets)) throw new Error('heartbeat.json needs a "targets" array');
  const out: HeartbeatTarget[] = [];
  for (const t of targets as unknown[]) {
    if (typeof t !== 'object' || t === null) throw new Error('heartbeat target must be an object');
    const { url, token } = t as Record<string, unknown>;
    if (typeof url !== 'string' || typeof token !== 'string') throw new Error('heartbeat target needs "url" and "token"');
    if (!TOKEN_RE.test(token)) throw new Error(`heartbeat token must be ${TOKEN_HELP}`);
    validateTargetUrl(url);
    out.push({ url, token });
  }
  return out;
}

/** `undefined` when the file does not exist (reporter off); throws when it exists but is wrong. */
export async function loadHeartbeatConfig(configDir: string): Promise<HeartbeatTarget[] | undefined> {
  let text: string;
  try {
    text = await readFile(join(configDir, HEARTBEAT_CONFIG_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const targets = parseHeartbeatConfig(text);
  return targets.length === 0 ? undefined : targets;
}

// ── receiving side: strict validation ───────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.length <= max ? v : undefined;
}

/**
 * Text that ends up inside a mail sent from the owner's own domain: no control characters (a
 * machine-chosen name must not be able to fake a line of instructions), newlines only where a
 * multi-line message is legitimate.
 */
// eslint-disable-next-line no-control-regex
const clean = (v: string, keepNewlines = false): string => v.replace(keepNewlines ? /[\u0000-\u0008\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, ' ');

function parseMachine(v: unknown): MachineAlertInput | undefined {
  if (!isObj(v)) return undefined;
  const id = str(v['id'], 128);
  const rawName = str(v['name'], 256);
  const name = rawName === undefined ? undefined : clean(rawName);
  const createdAt = str(v['createdAt'], 64);
  if (id === undefined || name === undefined || createdAt === undefined || typeof v['enabled'] !== 'boolean') return undefined;
  const out: MachineAlertInput = { id, name, enabled: v['enabled'], createdAt };
  if (v['firstSnapshotAt'] !== undefined) {
    const f = str(v['firstSnapshotAt'], 64);
    if (f === undefined) return undefined;
    out.firstSnapshotAt = f;
  }
  if (v['lastRun'] !== undefined) {
    const r = v['lastRun'];
    if (!isObj(r) || typeof r['ok'] !== 'boolean') return undefined;
    const rawMessage = str(r['message'], 4_096);
    if (rawMessage === undefined) return undefined;
    const lastRun: NonNullable<MachineAlertInput['lastRun']> = { ok: r['ok'], message: clean(rawMessage, true) };
    for (const k of ['stopped', 'finishedAt', 'snapshotId'] as const) {
      if (r[k] !== undefined) {
        const s = str(r[k], 256);
        if (s === undefined) return undefined;
        lastRun[k] = s;
      }
    }
    // Optional diagnostics (daemons before 2026-12-01 do not send them). Malformed ones are DROPPED,
    // not refused: refusing the beat would let a bad count silence the whole host into "offline".
    if (typeof r['incomplete'] === 'boolean') lastRun.incomplete = r['incomplete'];
    const e = r['errors'];
    if (typeof e === 'number' && Number.isSafeInteger(e) && e >= 0) lastRun.errors = e;
    out.lastRun = lastRun;
  }
  return out;
}

/**
 * Rebuilds a heartbeat field by field from an untrusted body — nothing is copied across wholesale,
 * lengths are capped, and anything malformed refuses the whole beat (a half-believed heartbeat is
 * worse than none: it would reset the silence clock).
 */
export function parseHeartbeat(raw: unknown): Heartbeat | undefined {
  if (!isObj(raw) || raw['v'] !== 1) return undefined;
  const host = str(raw['host'], 256);
  const platform = str(raw['platform'], 32);
  const daemonVersion = str(raw['daemonVersion'], 64);
  const sentAt = str(raw['sentAt'], 64);
  const bridgeCondition = str(raw['bridgeCondition'], 64);
  const loggedIn = raw['loggedIn'];
  if (
    host === undefined ||
    platform === undefined ||
    daemonVersion === undefined ||
    sentAt === undefined ||
    bridgeCondition === undefined ||
    (loggedIn !== true && loggedIn !== false && loggedIn !== 'unknown')
  ) {
    return undefined;
  }
  const rawMachines = raw['machines'];
  if (!Array.isArray(rawMachines) || rawMachines.length > MAX_MACHINES_PER_HEARTBEAT) return undefined;
  const machines: MachineAlertInput[] = [];
  for (const m of rawMachines as unknown[]) {
    const parsed = parseMachine(m);
    if (parsed === undefined) return undefined;
    machines.push(parsed);
  }
  return { v: 1, host, platform, daemonVersion, sentAt, loggedIn, bridgeCondition, machines };
}

// ── sending side ────────────────────────────────────────────────────────────

export interface HeartbeatReporterOptions {
  targets: HeartbeatTarget[];
  /** Builds the payload; called once per beat. A throw skips the beat (and is logged once). */
  snapshot: () => Promise<Heartbeat>;
  logger?: LoggerLike;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  timeoutMs?: number;
}

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * Posts a heartbeat to every target on an interval. Failures are expected (the monitor may be
 * rebooting, the tailnet may be down) and must be cheap: logged on the transition to failing and
 * on recovery, never per beat, and never fatal to the daemon.
 */
export class HeartbeatReporter {
  readonly #o: HeartbeatReporterOptions;
  readonly #log: LoggerLike;
  readonly #fetch: typeof fetch;
  readonly #failing = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  #inFlight: Promise<void> | undefined;

  constructor(options: HeartbeatReporterOptions) {
    this.#o = options;
    this.#log = options.logger ?? nullLogger;
    this.#fetch = options.fetchImpl ?? fetch;
    for (const t of options.targets) {
      this.#log.addSecret(t.token);
      validateTargetUrl(t.url);
    }
  }

  start(): void {
    if (this.#timer !== undefined || this.#stopped) return;
    const every = this.#o.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    // First beat soon, not after a full interval: a restarted daemon should be seen again promptly.
    const first = setTimeout(() => void this.beat(), 5_000);
    first.unref?.();
    this.#timer = setInterval(() => void this.beat(), every);
    this.#timer.unref?.();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#inFlight;
  }

  /** One beat to every target. Never throws; overlapping beats are dropped. */
  async beat(): Promise<void> {
    if (this.#stopped || this.#inFlight !== undefined) return;
    this.#inFlight = this.#beat().finally(() => {
      this.#inFlight = undefined;
    });
    await this.#inFlight;
  }

  async #beat(): Promise<void> {
    let body: string;
    try {
      const beat = await this.#o.snapshot();
      // Keep the sender within what the receiver accepts, or one over-long list would turn into
      // "malformed" on every beat and read as the machine being off.
      body = JSON.stringify({ ...beat, machines: beat.machines.slice(0, MAX_MACHINES_PER_HEARTBEAT) });
    } catch (err) {
      this.#log.warn('could not build a heartbeat', { error: err instanceof Error ? err.message : String(err) });
      return;
    }
    await Promise.all(
      this.#o.targets.map(async (target) => {
        let problem: string | undefined;
        try {
          const res = await this.#fetch(target.url, {
            method: 'POST',
            headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
            body,
            signal: AbortSignal.timeout(this.#o.timeoutMs ?? 10_000),
            // A redirect would re-send the bearer token wherever the answer points.
            redirect: 'error',
          });
          if (!res.ok) problem = `HTTP ${String(res.status)}`;
          else await res.arrayBuffer().catch(() => undefined);
        } catch (err) {
          problem = err instanceof Error ? err.message : String(err);
        }
        const key = target.url;
        if (problem !== undefined) {
          if (!this.#failing.has(key)) {
            this.#failing.add(key);
            this.#log.warn('heartbeat not delivered — will keep trying', { target: key, problem });
          }
        } else if (this.#failing.delete(key)) {
          this.#log.info('heartbeat delivered again', { target: key });
        }
      }),
    );
  }
}
