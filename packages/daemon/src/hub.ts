import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { assertTailscaleRange } from '@lowscramble/ipc';
import {
  AlertMonitor,
  DEFAULT_STALE_HOURS,
  type AlertConfig,
  type AlertMail,
  type AlertNotice,
  type BaseSnapshot,
  type SendMail,
} from './alerts.js';
import {
  DEFAULT_MONITOR_PORT,
  HEARTBEAT_PATH,
  MAX_HEARTBEAT_BYTES,
  TOKEN_HELP,
  TOKEN_RE,
  parseHeartbeat,
  validateTargetUrl,
  type Heartbeat,
} from './heartbeat.js';
import type { LoggerLike } from './logging.js';
import { nullLogger } from './logging.js';
import { NOTIFY_EXPORT_PATH, NotifyLog, buildNotifyEvent } from './notifyLog.js';

/**
 * The CENTRAL monitor: one always-on host (ByHoster; homeserver as standby) that watches every machine.
 *
 * Why a separate instance: a machine cannot report that it is off, asleep, crashed or logged out of
 * the tailnet — and a laptop mailing about itself is exactly the alert that never arrives when it
 * matters. So daemons only push heartbeats (`heartbeat.ts`); THIS process decides, from what it
 * receives and from what it STOPS receiving, whether a machine can still make restore points, and
 * it is the only thing that holds a mail key.
 *
 * It reuses the per-machine logic in `alerts.ts` unchanged (one {@link AlertMonitor} per machine,
 * each with its own persisted dedupe state) and adds one condition: `offline`.
 *
 * Trust model, in one paragraph: the listener binds a Tailscale address (100.64.0.0/10) or loopback
 * — never a wildcard. A machine proves who it is with a per-machine bearer token; the monitor names
 * the machine by the TOKEN, never by anything inside the payload, so one stolen laptop cannot
 * report as homeserver. Bodies are size-capped and rebuilt field by field. The token is compared in
 * constant time against every configured token. `/healthz` is unauthenticated and says only `ok`.
 *
 * Redundancy: `role: 'standby'` runs the same thing on a second host (homeserver) and stays SILENT
 * while the primary answers `/healthz`; after `takeoverMinutes` of silence from the primary it
 * starts mailing — plus one mail saying the primary monitor itself is down — and falls quiet again
 * when the primary is back. A duplicate mail around a switch-over is acceptable; none is not.
 */

export const MONITOR_CONFIG_FILE = 'monitor.json';
export const MONITOR_STATE_FILE = 'monitor-state.json';
/** The alert log a notification hub pulls (see `notifyLog.ts`); lives in the state directory. */
export const NOTIFY_LOG_FILE = 'notify-events.jsonl';

/** A heartbeat younger than this still describes the machine; older, the machine is "silent". */
export const FRESH_MS = 10 * 60_000;
/** One accepted heartbeat per machine per this long — a valid token is not a licence to flood. */
const MIN_BEAT_GAP_MS = 5_000;
const TICK_MS = 60_000;
/** A machine's monitor may send this many mails per hour; the rest wait (a stolen token must not flood). */
const MAIL_BUDGET_PER_HOUR = 12;
/** `/healthz` reports unhealthy when no round has completed for this long. */
const HEALTHZ_STALE_MS = 5 * TICK_MS;
const FIRST_TICK_MS = 30_000;
/**
 * The alert log is only a delivery channel while somebody reads it: when no authorised pull has come for
 * this long - or none since the monitor started (hub down, wrong token, hub stopped pulling) - alerts are
 * mailed the old way instead of piling up unread. The hub pulls every few minutes, so this rides out a
 * reboot but not a lost hub.
 */
export const NOTIFY_PULL_STALE_MS = 30 * 60_000;

export interface MonitorMachine {
  /** Lower-case id used in mail subjects and state file names. */
  name: string;
  token: string;
  /** Silence beyond this is an `offline` incident. A laptop may be off for days; homeserver may not. */
  offlineAfterMs: number;
}

export interface MonitorConfig {
  /** `"tailscale"` = this host's Tailscale IPv4, else a literal tailnet/loopback address. */
  listen: string;
  port: number;
  role: 'primary' | 'standby';
  /** Standby only: base URL of the primary (its `/healthz` is polled). */
  primaryUrl?: string;
  takeoverMs: number;
  to: string[];
  from: string;
  staleMs: number;
  machines: MonitorMachine[];
  /**
   * Optional. When present, non-urgent alerts are logged for a notification hub to pull from
   * `GET /v1/alerts` (bearer `token`) instead of being mailed one by one. Absent = every alert is a
   * direct mail, as before.
   */
  notify?: { token: string };
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function parseMonitorConfig(text: string): MonitorConfig {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('monitor.json must be an object');
  const r = raw as Record<string, unknown>;

  const listen = r['listen'] === undefined ? 'tailscale' : r['listen'];
  if (typeof listen !== 'string') throw new Error('"listen" must be a string');
  if (listen !== 'tailscale') assertBindable(listen);

  const port = r['port'] === undefined ? DEFAULT_MONITOR_PORT : r['port'];
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('"port" must be a port number');

  const role = r['role'] === undefined ? 'primary' : r['role'];
  if (role !== 'primary' && role !== 'standby') throw new Error('"role" must be "primary" or "standby"');
  let primaryUrl: string | undefined;
  if (role === 'standby') {
    if (typeof r['primaryUrl'] !== 'string') throw new Error('a standby monitor needs "primaryUrl"');
    primaryUrl = r['primaryUrl'];
    validateTargetUrl(primaryUrl); // http only to a tailnet/loopback address, https otherwise; no credentials
  }
  const takeoverMinutes = r['takeoverMinutes'] === undefined ? 15 : r['takeoverMinutes'];
  if (typeof takeoverMinutes !== 'number' || !(takeoverMinutes >= 1)) throw new Error('"takeoverMinutes" must be >= 1');

  const alert = r['alert'];
  if (typeof alert !== 'object' || alert === null) throw new Error('monitor.json needs an "alert" block {to, from}');
  const a = alert as Record<string, unknown>;
  const toRaw = Array.isArray(a['to']) ? (a['to'] as unknown[]) : typeof a['to'] === 'string' ? [a['to']] : [];
  const to = toRaw.filter((x): x is string => typeof x === 'string' && /^[^@\s]+@[^@\s]+$/.test(x));
  if (to.length === 0) throw new Error('"alert.to" needs at least one valid address');
  if (typeof a['from'] !== 'string' || a['from'].trim() === '') throw new Error('"alert.from" is required (a verified Resend sender)');
  const staleHours = a['staleHours'] === undefined ? DEFAULT_STALE_HOURS : a['staleHours'];
  if (typeof staleHours !== 'number' || !(staleHours >= 1)) throw new Error('"alert.staleHours" must be >= 1');

  const rawMachines = r['machines'];
  if (!Array.isArray(rawMachines) || rawMachines.length === 0) throw new Error('monitor.json needs a non-empty "machines" array');
  const machines: MonitorMachine[] = [];
  const names = new Set<string>();
  const tokens = new Set<string>();
  for (const m of rawMachines as unknown[]) {
    if (typeof m !== 'object' || m === null) throw new Error('a machine entry must be an object');
    const e = m as Record<string, unknown>;
    const name = e['name'];
    const token = e['token'];
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`machine name must match ${String(NAME_RE)}`);
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
      throw new Error(`machine "${name}": token must be ${TOKEN_HELP}`);
    }
    if (names.has(name)) throw new Error(`duplicate machine name "${name}"`);
    if (tokens.has(token)) throw new Error(`machine "${name}" shares a token with another machine — every machine needs its own`);
    names.add(name);
    tokens.add(token);
    const hours = e['offlineAfterHours'] === undefined ? 6 : e['offlineAfterHours'];
    if (typeof hours !== 'number' || !(hours >= 0.05)) throw new Error(`machine "${name}": "offlineAfterHours" must be a positive number`);
    machines.push({ name, token, offlineAfterMs: hours * 3_600_000 });
  }

  let notify: { token: string } | undefined;
  const rawNotify = r['notify'];
  if (rawNotify !== undefined) {
    if (typeof rawNotify !== 'object' || rawNotify === null || Array.isArray(rawNotify)) throw new Error('"notify" must be an object {token}');
    const token = (rawNotify as Record<string, unknown>)['token'];
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error(`"notify.token" must be ${TOKEN_HELP}`);
    // One secret per purpose: a machine's heartbeat token must not read alerts, nor the reverse.
    if (tokens.has(token)) throw new Error('"notify.token" must differ from every machine token');
    notify = { token };
  }

  return {
    listen,
    port,
    role,
    ...(primaryUrl !== undefined ? { primaryUrl } : {}),
    takeoverMs: takeoverMinutes * 60_000,
    to,
    from: a['from'].trim(),
    staleMs: staleHours * 3_600_000,
    machines,
    ...(notify !== undefined ? { notify } : {}),
  };
}

/** Loopback or a tailnet literal — never a wildcard, never a LAN address, never a hostname. */
export function assertBindable(host: string): void {
  if (host === '127.0.0.1') return;
  assertTailscaleRange(host);
}

// ── the hub ─────────────────────────────────────────────────────────────────

interface HubState {
  version: 1;
  welcomed?: boolean;
  /** Epoch ms of the last accepted heartbeat, per machine. */
  lastSeen: Record<string, number>;
  /** The last accepted heartbeat, per machine. */
  beats: Record<string, Heartbeat>;
  /** When the last round completed - what lets a restart tell its own downtime from a machine's silence. */
  lastTickAt?: number;
  /** Standby: when the primary first stopped answering (cleared when it answers). */
  primaryDownSince?: number;
  /** Standby: the "primary is down, I am alerting" mail was delivered for the current outage. */
  takeoverMailed?: boolean;
}

export interface MonitorHubOptions {
  config: MonitorConfig;
  /** The address to bind — already resolved (the entry point resolves `"tailscale"`). */
  listenHost: string;
  stateDir: string;
  /** Resend key; the same sender serves every machine's monitor. */
  apiKey: string;
  send: SendMail;
  logger?: LoggerLike;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Tests drive `tick()` themselves. Default true. */
  autoTick?: boolean;
}

const H = 3_600_000;
const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

export class MonitorHub {
  readonly #o: MonitorHubOptions;
  readonly #log: LoggerLike;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  readonly #startedAt: number;
  readonly #tokenHashes: { name: string; hash: Buffer }[];
  /** Present only when `notify` is configured. */
  readonly #notifyLog: NotifyLog | undefined;
  readonly #notifyTokenHash: Buffer | undefined;
  readonly #monitors = new Map<string, AlertMonitor>();
  readonly #lastAccepted = new Map<string, number>();
  #state: HubState = { version: 1, lastSeen: {}, beats: {} };
  #server: Server | undefined;
  #timer: NodeJS.Timeout | undefined;
  #firstTimer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> | undefined;
  #stopped = false;
  #stopping: Promise<void> | undefined;
  /** Per machine: the earliest moment its silence is counted from. */
  readonly #silenceFloor = new Map<string, number>();
  readonly #mailTimes = new Map<string, number[]>();
  #stormMailedAt = 0;
  #sendFailures = 0;
  #lastAuthWarnAt = 0;
  #lastExportAuthWarnAt = 0;
  /** Last authorised pull of the alert log. None since this process started = nobody is reading it (yet). */
  #lastPullAt: number | undefined;

  constructor(options: MonitorHubOptions) {
    this.#o = options;
    this.#log = options.logger ?? nullLogger;
    this.#now = options.now ?? ((): number => Date.now());
    this.#fetch = options.fetchImpl ?? fetch;
    this.#startedAt = this.#now();
    assertBindable(options.listenHost);
    this.#log.addSecret(options.apiKey);
    this.#tokenHashes = options.config.machines.map((m) => {
      this.#log.addSecret(m.token);
      return { name: m.name, hash: sha(m.token) };
    });
    if (options.config.notify !== undefined) {
      this.#log.addSecret(options.config.notify.token);
      this.#notifyTokenHash = sha(options.config.notify.token);
      this.#notifyLog = new NotifyLog(join(options.stateDir, NOTIFY_LOG_FILE));
    }
    const alertConfig: AlertConfig = {
      to: options.config.to,
      from: options.config.from,
      apiKey: options.apiKey,
      staleMs: options.config.staleMs,
    };
    for (const m of options.config.machines) {
      this.#monitors.set(
        m.name,
        new AlertMonitor({
          config: alertConfig,
          statePath: join(options.stateDir, `alerts-state-${m.name}.json`),
          send: (mail) => this.#deliver(m.name, mail),
          logger: this.#log,
          now: this.#now,
          welcome: false,
          canSend: () => this.#maySend(),
          ...(this.#notifyLog !== undefined ? { notify: (notice: AlertNotice) => this.#notify(m.name, notice) } : {}),
          snapshot: async () => this.#snapshotFor(m),
        }),
      );
    }
  }

  /** The port actually bound (useful when configured as 0). */
  get port(): number {
    const a = this.#server?.address();
    return a !== null && a !== undefined && typeof a === 'object' ? (a as AddressInfo).port : this.#o.config.port;
  }

  async start(): Promise<void> {
    await this.#loadState();
    for (const m of this.#o.config.machines) {
      // Excuse the monitor's OWN downtime - nothing could be received while it was down - but only
      // for a machine that was not already past its allowance when the monitor went away: one that
      // was already offline stays offline, instead of being "resolved" by a restart.
      const last = this.#state.lastSeen[m.name];
      const prev = this.#state.lastTickAt;
      const alreadyOffline = prev !== undefined && last !== undefined && prev - last > m.offlineAfterMs;
      this.#silenceFloor.set(m.name, alreadyOffline ? 0 : this.#startedAt);
    }
    // connectionsCheckingInterval: Node enforces the header timeout only on this cadence (default 30 s).
    const server = createServer({ connectionsCheckingInterval: 5_000 }, (req, res) => void this.#handle(req, res));
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    server.maxConnections = 64;
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.#o.config.port, this.#o.listenHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (err) => this.#log.error('monitor listener error', { error: err.message }));
    this.#log.info('central monitor listening', {
      host: this.#o.listenHost,
      port: this.port,
      role: this.#o.config.role,
      machines: this.#o.config.machines.map((m) => m.name),
    });
    if (this.#o.autoTick !== false) {
      this.#firstTimer = setTimeout(() => void this.tick(), FIRST_TICK_MS);
      this.#timer = setInterval(() => void this.tick(), TICK_MS);
      this.#firstTimer.unref?.();
      this.#timer.unref?.();
    }
  }

  stop(): Promise<void> {
    this.#stopping ??= this.#stop();
    return this.#stopping;
  }

  async #stop(): Promise<void> {
    this.#stopped = true;
    if (this.#firstTimer !== undefined) clearTimeout(this.#firstTimer);
    if (this.#timer !== undefined) clearInterval(this.#timer);
    await this.#ticking;
    await Promise.all([...this.#monitors.values()].map((m) => m.stop()));
    const server = this.#server;
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    await this.#saveState();
  }

  // ── receiving ─────────────────────────────────────────────────────────────

  #machineForToken(header: string | undefined): string | undefined {
    const m = /^Bearer ([^\s]+)$/.exec(header ?? '');
    if (m?.[1] === undefined) return undefined;
    const given = sha(m[1]);
    let found: string | undefined;
    // Compare against EVERY token, no early exit: how long this takes must not say which matched.
    for (const t of this.#tokenHashes) if (timingSafeEqual(given, t.hash)) found = t.name;
    return found;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body?: string): void => {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
    };
    try {
      const path = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && path === '/healthz') {
        // "Answering" is not "working": a monitor whose rounds stopped completing, or whose mail has
        // been failing, must not keep a standby quiet. Says nothing else - no machine names.
        const lastRound = this.#state.lastTickAt ?? this.#startedAt;
        const healthy = this.#now() - lastRound < HEALTHZ_STALE_MS && this.#sendFailures < 3;
        return reply(healthy ? 200 : 503, healthy ? '{"ok":true}' : '{"ok":false}');
      }
      if (path === NOTIFY_EXPORT_PATH && this.#notifyLog !== undefined) return await this.#handleExport(req, res, reply);
      if (path !== HEARTBEAT_PATH) return reply(404, '{"error":"not found"}');
      if (req.method !== 'POST') return reply(405, '{"error":"method not allowed"}');

      // Authenticate BEFORE reading a byte of the body.
      const name = this.#machineForToken(req.headers.authorization);
      if (name === undefined) {
        const t = this.#now();
        if (t - this.#lastAuthWarnAt > 60_000) {
          this.#lastAuthWarnAt = t;
          this.#log.warn('heartbeat refused: unknown token (logged at most once a minute)', { from: req.socket.remoteAddress });
        }
        return reply(401, '{"error":"unauthorized"}');
      }
      const declared = Number(req.headers['content-length'] ?? 0);
      if (declared > MAX_HEARTBEAT_BYTES) return reply(413, '{"error":"too large"}');
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return reply(415, '{"error":"json only"}');
      }

      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buf = chunk as Buffer;
        size += buf.length;
        if (size > MAX_HEARTBEAT_BYTES) {
          reply(413, '{"error":"too large"}');
          req.destroy();
          return;
        }
        chunks.push(buf);
      }
      let beat: Heartbeat | undefined;
      try {
        beat = parseHeartbeat(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        beat = undefined;
      }
      if (beat === undefined) return reply(400, '{"error":"malformed heartbeat"}');

      const now = this.#now();
      const last = this.#lastAccepted.get(name);
      if (last !== undefined && now - last < MIN_BEAT_GAP_MS) return reply(429, '{"error":"slow down"}');
      this.#lastAccepted.set(name, now);
      this.recordBeat(name, beat, now);
      reply(204);
    } catch (err) {
      this.#log.warn('heartbeat handling failed', { error: err instanceof Error ? err.message : String(err) });
      reply(500, '{"error":"internal"}');
    }
  }

  /**
   * `GET /v1/alerts?offset=N` — the alert log from byte N, for a notification hub. Own bearer token
   * (never a machine's), checked BEFORE anything else, constant time, no early exit. Read-only, and
   * one answer is size-capped; the hub asks again from the `_next_offset` it was given.
   */
  async #handleExport(req: IncomingMessage, res: ServerResponse, reply: (status: number, body?: string) => void): Promise<void> {
    const log = this.#notifyLog;
    const expected = this.#notifyTokenHash;
    if (log === undefined || expected === undefined) return reply(404, '{"error":"not found"}');
    const given = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? '')?.[1];
    // Always hash and compare, even with no token presented, so the time says nothing.
    const authorized = timingSafeEqual(sha(given ?? ''), expected) && given !== undefined;
    if (!authorized) {
      const t = this.#now();
      if (t - this.#lastExportAuthWarnAt > 60_000) {
        this.#lastExportAuthWarnAt = t;
        this.#log.warn('alert export refused: wrong or missing token (logged at most once a minute)', { from: req.socket.remoteAddress });
      }
      return reply(401, '{"error":"unauthorized"}');
    }
    if (req.method !== 'GET') return reply(405, '{"error":"method not allowed"}');
    const raw = new URL(req.url ?? '/', 'http://monitor.invalid').searchParams.get('offset') ?? '0';
    if (!/^\d{1,15}$/.test(raw)) return reply(400, '{"error":"offset must be a number"}');
    this.#lastPullAt = this.#now();
    const { lines, next } = await log.read(Number(raw));
    if (res.headersSent) return;
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`${lines.map((l) => `${l}\n`).join('')}${JSON.stringify({ _next_offset: next })}\n`);
  }

  /**
   * Hand one alert to the log a notification hub pulls - but only while the hub is actually pulling it
   * (see {@link NOTIFY_PULL_STALE_MS}). Counts against the same hourly budget as mail
   * (a flapping machine must not flood the hub's Telegram either); over budget, or on a write error,
   * it says "no" and the alert falls back to the direct mail path, which has the storm handling.
   */
  async #notify(machine: string, notice: AlertNotice): Promise<boolean> {
    const log = this.#notifyLog;
    if (log === undefined) return false;
    const now = this.#now();
    // Nobody is reading the log: do not write into the void, let the mail path carry it.
    if (this.#lastPullAt === undefined || now - this.#lastPullAt > NOTIFY_PULL_STALE_MS) return false;
    const times = (this.#mailTimes.get(machine) ?? []).filter((t) => now - t < H);
    if (times.length >= MAIL_BUDGET_PER_HOUR) {
      this.#mailTimes.set(machine, times);
      return false;
    }
    try {
      await log.append(
        buildNotifyEvent({
          now,
          host: machine,
          subject: notice.subject,
          body: notice.body,
          severity: notice.severity,
          state: notice.state,
          key: `lowscramble|${machine}|${notice.key}`,
          ...(notice.mailed !== undefined ? { mailed: notice.mailed } : {}),
        }),
      );
      times.push(now);
      this.#mailTimes.set(machine, times);
      return true;
    } catch (err) {
      this.#log.warn('could not write the alert log', { error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** Accepts an already-authenticated, already-validated heartbeat. */
  recordBeat(name: string, beat: Heartbeat, now = this.#now()): void {
    this.#state.lastSeen[name] = now;
    this.#state.beats[name] = beat;
  }

  // ── judging ───────────────────────────────────────────────────────────────

  /**
   * What the per-machine monitor is shown. A machine that has gone quiet is NOT shown its last
   * heartbeat as if it were current: its state is "unknown" (open conditions stay open, none are
   * raised or "resolved" on a guess) and the only live condition is `offline`.
   *
   * Silence is measured from the later of the last heartbeat and THIS PROCESS' start: while the
   * monitor itself was down nothing could be received, so a monitor reboot must not read as every
   * machine having just gone dark.
   */
  #snapshotFor(m: MonitorMachine): BaseSnapshot {
    const now = this.#now();
    const lastSeen = this.#state.lastSeen[m.name];
    const beat = this.#state.beats[m.name];
    const silentForMs = now - Math.max(lastSeen ?? 0, this.#silenceFloor.get(m.name) ?? this.#startedAt);
    // A machine allowed only a few minutes of silence must not still be shown as current after them.
    const fresh = beat !== undefined && lastSeen !== undefined && now - lastSeen < Math.min(FRESH_MS, m.offlineAfterMs);
    return {
      host: m.name,
      platform: (beat?.platform ?? 'linux') as NodeJS.Platform,
      loggedIn: fresh ? beat.loggedIn : 'unknown',
      bridgeCondition: fresh ? beat.bridgeCondition : 'unknown',
      machines: fresh ? beat.machines : [],
      silentForMs,
      silentAfterMs: m.offlineAfterMs,
      blind: !fresh,
    };
  }

  /** Every mail goes through here: a per-sender hourly budget, and a count of consecutive failures. */
  async #deliver(sender: string, mail: AlertMail): Promise<void> {
    const now = this.#now();
    const times = (this.#mailTimes.get(sender) ?? []).filter((t) => now - t < H);
    if (times.length >= MAIL_BUDGET_PER_HOUR) {
      this.#mailTimes.set(sender, times);
      this.#log.warn('mail budget exhausted - holding mail', { sender });
      if (now - this.#stormMailedAt > H) {
        // One digest, outside the budget, so the owner learns that something is shouting.
        this.#stormMailedAt = now;
        await this.#o
          .send({
            from: mail.from,
            to: mail.to,
            subject: `[LowScramble] ${sender} is raising an unusual number of alerts - further mail held`,
            text:
              `More than ${String(MAIL_BUDGET_PER_HOUR)} alert mails about ${sender} in the last hour. ` +
              `The rest are held and sent as the hourly budget frees up. If you did not expect this, ` +
              `${sender} may be misbehaving, or its token may be in the wrong hands: rotate it in monitor.json.`,
          })
          .catch(() => undefined);
      }
      throw new Error(`mail budget exhausted for ${sender}`);
    }
    try {
      await this.#o.send(mail);
      times.push(now);
      this.#mailTimes.set(sender, times);
      this.#sendFailures = 0;
    } catch (err) {
      this.#sendFailures++;
      throw err;
    }
  }

  /** Standby only: has the primary been silent long enough that this instance should speak? */
  #maySend(): boolean {
    if (this.#o.config.role !== 'standby') return true;
    const since = this.#state.primaryDownSince;
    return since !== undefined && this.#now() - since >= this.#o.config.takeoverMs;
  }

  async #checkPrimary(): Promise<void> {
    const base = this.#o.config.primaryUrl;
    if (this.#o.config.role !== 'standby' || base === undefined) return;
    let up = false;
    try {
      const res = await this.#fetch(new URL('/healthz', base), { signal: AbortSignal.timeout(5_000), redirect: 'error' });
      up = res.ok;
      await res.arrayBuffer().catch(() => undefined);
    } catch {
      up = false;
    }
    const now = this.#now();
    const mail = async (subject: string, text: string): Promise<boolean> => {
      try {
        await this.#deliver('hub', { from: this.#o.config.from, to: this.#o.config.to, subject, text });
        return true;
      } catch (err) {
        this.#log.warn('could not send a standby mail — will retry', { error: err instanceof Error ? err.message : String(err) });
        return false;
      }
    };
    if (up) {
      if (this.#state.primaryDownSince !== undefined) {
        if (this.#state.takeoverMailed === true) {
          const ok = await mail(
            '[LowScramble] the primary monitor is back',
            'The primary monitor answers again; this standby is quiet again.',
          );
          if (!ok) return; // keep the flags so the next tick retries
        }
        delete this.#state.primaryDownSince;
        delete this.#state.takeoverMailed;
        // Whatever was mailed during the takeover is the primary's to judge again.
        for (const monitor of this.#monitors.values()) monitor.reset();
      }
      return;
    }
    this.#state.primaryDownSince ??= now;
    if (this.#maySend() && this.#state.takeoverMailed !== true) {
      const mins = Math.round((now - this.#state.primaryDownSince) / 60_000);
      const ok = await mail(
        '[LowScramble] the primary monitor is not answering — standby is alerting',
        `The primary monitor (${base}) has not answered for ${String(mins)} minutes. ` +
          `Until it is back this standby sends the alerts instead; if this is the first you hear of it, ` +
          `check that host (is it up, is its Tailscale connected, is the lowscramble-monitor service running).`,
      );
      if (ok) this.#state.takeoverMailed = true;
    }
  }

  /** One round: judge every machine, mail what is due. Never throws; rounds do not overlap. */
  async tick(): Promise<void> {
    if (this.#stopped || this.#ticking !== undefined) return;
    this.#ticking = this.#tick().finally(() => {
      this.#ticking = undefined;
    });
    await this.#ticking;
  }

  async #tick(): Promise<void> {
    try {
      await this.#checkPrimary();
      if (this.#o.config.role === 'primary' && this.#state.welcomed !== true) {
        try {
          await this.#deliver('hub', {
            from: this.#o.config.from,
            to: this.#o.config.to,
            subject: '[LowScramble] the central monitor is on',
            text:
              `Watching: ${this.#o.config.machines.map((m) => m.name).join(', ')}.\n\n` +
              `You will get a mail when a machine is logged out of Scramble, cannot back up, its newest restore point ` +
              `gets old, or it stops reporting at all. This is the only mail you get while all is well.`,
          });
          this.#state.welcomed = true;
        } catch (err) {
          this.#log.warn('could not send the welcome mail — will retry', { error: err instanceof Error ? err.message : String(err) });
        }
      }
      for (const monitor of this.#monitors.values()) {
        if (this.#stopped) break; // a slow Resend must not outlast the service's stop timeout
        await monitor.tick();
      }
      this.#state.lastTickAt = this.#now();
      await this.#saveState();
    } catch (err) {
      this.#log.warn('monitor round failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ── persistence ───────────────────────────────────────────────────────────

  async #loadState(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(join(this.#o.stateDir, MONITOR_STATE_FILE), 'utf8')) as Partial<HubState>;
      if (parsed.version !== 1) return;
      const known = new Set(this.#o.config.machines.map((m) => m.name));
      const lastSeen: Record<string, number> = {};
      const beats: Record<string, Heartbeat> = {};
      for (const name of known) {
        const t = parsed.lastSeen?.[name];
        if (typeof t === 'number' && Number.isFinite(t)) lastSeen[name] = t;
        const b = parseHeartbeat(parsed.beats?.[name]);
        if (b !== undefined) beats[name] = b;
      }
      this.#state = {
        version: 1,
        ...(parsed.welcomed === true ? { welcomed: true } : {}),
        lastSeen,
        beats,
        ...(typeof parsed.lastTickAt === 'number' ? { lastTickAt: parsed.lastTickAt } : {}),
        ...(typeof parsed.primaryDownSince === 'number' ? { primaryDownSince: parsed.primaryDownSince } : {}),
        ...(parsed.takeoverMailed === true ? { takeoverMailed: true } : {}),
      };
    } catch {
      /* first run or unreadable: start empty — silence is then counted from this start */
    }
  }

  async #saveState(): Promise<void> {
    const path = join(this.#o.stateDir, MONITOR_STATE_FILE);
    const tmp = `${path}.tmp-${String(process.pid)}`;
    try {
      await mkdir(this.#o.stateDir, { recursive: true });
      await writeFile(tmp, JSON.stringify(this.#state), { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, path);
    } catch (err) {
      this.#log.warn('could not persist the monitor state', { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
