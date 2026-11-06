#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveTailscaleIPv4 } from '@lowscramble/ipc';
import { resendSender } from './alerts.js';
import { MONITOR_CONFIG_FILE, MonitorHub, parseMonitorConfig } from './hub.js';
import { Logger } from './logging.js';
import { DAEMON_VERSION } from './version.js';

/**
 * Entry point of the CENTRAL monitor (`node dist/monitorMain.js`), run as a service on an always-on
 * host. Not the daemon: it backs up nothing and needs no Scramble session — only a tailnet address
 * to listen on, `monitor.json`, and a Resend key. See `hub.ts` for what it does and why.
 *
 *   --config-dir <dir>   default $LOWSCRAMBLE_MONITOR_DIR, else ~/.config/lowscramble-monitor
 *                        holds monitor.json and resend.key (or $RESEND_API_KEY)
 *   --state-dir <dir>    where dedupe/heartbeat state is kept; default: the config dir.
 *                        Under systemd the config dir is the read-only credentials directory and
 *                        the state dir is the unit's StateDirectory.
 */

const USAGE = `lowscramble-monitor ${DAEMON_VERSION}

Usage: node dist/monitorMain.js [--config-dir <dir>] [--state-dir <dir>]

  <dir>/monitor.json   machines, tokens, recipient (see packages/daemon/monitor/monitor.json.example)
  <dir>/resend.key     the Resend API key, one line (or set RESEND_API_KEY)
`;

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const given = argv[i + 1];
  if (given === undefined || given.startsWith('--')) throw new Error(`${name} needs a value`);
  return given;
}

function configDir(argv: string[]): string {
  return resolve(
    flag(argv, '--config-dir') ?? process.env['LOWSCRAMBLE_MONITOR_DIR'] ?? join(homedir(), '.config', 'lowscramble-monitor'),
  );
}

async function resendKey(dir: string): Promise<string> {
  const fromEnv = process.env['RESEND_API_KEY']?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  try {
    const first = (await readFile(join(dir, 'resend.key'), 'utf8')).split(/\r?\n/)[0]?.trim();
    if (first !== undefined && first !== '') return first;
  } catch {
    /* fall through */
  }
  throw new Error(`no Resend key: set RESEND_API_KEY or put it on one line in ${join(dir, 'resend.key')}`);
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  const logger = new Logger({ level: 'info' });
  const dir = configDir(argv);
  const stateDir = resolve(flag(argv, '--state-dir') ?? dir);
  const config = parseMonitorConfig(await readFile(join(dir, MONITOR_CONFIG_FILE), 'utf8'));
  const apiKey = await resendKey(dir);
  const listenHost = config.listen === 'tailscale' ? await resolveTailscaleIPv4() : config.listen;

  const hub = new MonitorHub({
    config,
    listenHost,
    stateDir,
    apiKey,
    send: resendSender(apiKey),
    logger,
  });
  await hub.start();

  await new Promise<void>((done) => {
    const stop = (signal: string): void => {
      logger.info('signal received — stopping', { signal });
      void hub.stop().finally(done);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
  });
  logger.close();
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    // No logger yet if config parsing failed: stderr reaches the journal all the same.
    process.stderr.write(`lowscramble-monitor: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  },
);
