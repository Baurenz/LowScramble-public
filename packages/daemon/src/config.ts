/**
 * Command-line flags and environment for the daemon.
 *
 * Two rules are load-bearing rather than stylistic:
 *
 * - **The bearer token is never taken from argv.** `/proc/<pid>/cmdline` is world-readable and
 *   `ps aux` shows every daemon's arguments to every local user, so a `--token <value>` flag would
 *   publish the ADR-0007 credential to the whole machine. It is read from a file (`--token-file`,
 *   `$SCRAMBLESYNC_TOKEN_FILE`, or systemd's `$CREDENTIALS_DIRECTORY/control-token`) or from
 *   `$SCRAMBLESYNC_TOKEN`. Passing `--token` is a hard error, not a silently-ignored flag — an
 *   operator who tried it must find out the value they just leaked is not in use.
 * - **`--tailscale` implies a token.** `ControlServer` enforces this too (ADR-0007), but failing
 *   here produces an actionable message instead of a constructor throw during startup.
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isLogLevel, type LogLevel } from './logging.js';

export class DaemonUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonUsageError';
  }
}

export interface DaemonConfig {
  /** Config root override (`--config-dir`, `$SCRAMBLESYNC_CONFIG_DIR`). */
  configDir?: string;
  /** Unix socket / named pipe path override (`--socket`, `$SCRAMBLESYNC_SOCKET`). */
  socketPath?: string;
  /** Bind the ADR-0007 Tailscale TCP listener in addition to the socket. */
  tailscale: boolean;
  /** Port for that listener. */
  tailscalePort: number | undefined;
  /** File the bearer token is read from. */
  tokenFile?: string;
  logLevel: LogLevel;
  /** Create the encrypted keystore if it does not exist yet (explicit first-run bootstrap). */
  bootstrapKeystore: boolean;
  help: boolean;
  version: boolean;
}

const TOKEN_ENV = 'SCRAMBLESYNC_TOKEN';
const TOKEN_FILE_ENV = 'SCRAMBLESYNC_TOKEN_FILE';
/** systemd `LoadCredentialEncrypted=control-token:…` lands here. */
const CREDENTIAL_NAME = 'control-token';

function truthy(value: string | undefined): boolean {
  return value === '1' || value === 'true' || value === 'yes';
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.length === 0 || value.startsWith('-')) {
    throw new DaemonUsageError(`${flag} requires a value`);
  }
  return value;
}

/** Parse argv (without `node` and the script path) plus the environment into a config. */
export function parseDaemonArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const config: DaemonConfig = {
    tailscale: truthy(env['SCRAMBLESYNC_TAILSCALE']),
    tailscalePort: parsePort(env['SCRAMBLESYNC_TAILSCALE_PORT']),
    logLevel: isLogLevel(env['SCRAMBLESYNC_LOG_LEVEL']) ? env['SCRAMBLESYNC_LOG_LEVEL'] : 'info',
    bootstrapKeystore: truthy(env['SCRAMBLESYNC_BOOTSTRAP_KEYSTORE']),
    help: false,
    version: false,
  };
  const configDirEnv = env['SCRAMBLESYNC_CONFIG_DIR'];
  if (configDirEnv !== undefined && configDirEnv.length > 0) config.configDir = configDirEnv;
  const socketEnv = env['SCRAMBLESYNC_SOCKET'];
  if (socketEnv !== undefined && socketEnv.length > 0) config.socketPath = socketEnv;
  const tokenFileEnv = env[TOKEN_FILE_ENV];
  if (tokenFileEnv !== undefined && tokenFileEnv.length > 0) config.tokenFile = tokenFileEnv;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === undefined) continue;
    const eq = raw.indexOf('=');
    const flag = raw.startsWith('--') && eq > 0 ? raw.slice(0, eq) : raw;
    const inline = raw.startsWith('--') && eq > 0 ? raw.slice(eq + 1) : undefined;
    const next = (): string => {
      if (inline !== undefined) return requireValue(flag, inline);
      i += 1;
      return requireValue(flag, argv[i]);
    };

    switch (flag) {
      case '--help':
      case '-h':
        config.help = true;
        break;
      case '--version':
      case '-V':
        config.version = true;
        break;
      case '--config-dir':
        config.configDir = next();
        break;
      case '--socket':
        config.socketPath = next();
        break;
      case '--tailscale':
        config.tailscale = true;
        // `--tailscale=41234` is accepted as a port shorthand; bare `--tailscale` uses the default.
        if (inline !== undefined) config.tailscalePort = parsePortOrThrow(inline);
        break;
      case '--tailscale-port':
        config.tailscalePort = parsePortOrThrow(next());
        break;
      case '--token-file':
        config.tokenFile = next();
        break;
      case '--token':
        throw new DaemonUsageError(
          'refusing --token: a bearer token must never be passed on the command line (argv is ' +
            'world-readable via /proc/<pid>/cmdline). Use --token-file, $SCRAMBLESYNC_TOKEN_FILE, ' +
            `or $${TOKEN_ENV}.`,
        );
      case '--log-level': {
        const value = next();
        if (!isLogLevel(value)) {
          throw new DaemonUsageError(`--log-level must be one of debug|info|warn|error, got "${value}"`);
        }
        config.logLevel = value;
        break;
      }
      case '--bootstrap-keystore':
        config.bootstrapKeystore = true;
        break;
      default:
        throw new DaemonUsageError(`unknown option ${JSON.stringify(raw)} (try --help)`);
    }
  }

  if (config.configDir !== undefined && !isAbsolute(config.configDir)) {
    throw new DaemonUsageError('--config-dir must be an absolute path');
  }
  return config;
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

function parsePortOrThrow(value: string): number {
  const port = parsePort(value);
  if (port === undefined) throw new DaemonUsageError(`invalid port ${JSON.stringify(value)}`);
  return port;
}

/**
 * Resolve the control-API bearer token, in priority order: `--token-file` /
 * `$SCRAMBLESYNC_TOKEN_FILE` → systemd credential → `$SCRAMBLESYNC_TOKEN`.
 *
 * Returns `undefined` when no token is configured — which is fine for a socket-only daemon and
 * fatal for `--tailscale` (checked by the caller so the message can name the flag).
 */
export function resolveControlToken(
  config: DaemonConfig,
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string | undefined {
  if (config.tokenFile !== undefined) {
    let contents: string;
    try {
      contents = readFile(config.tokenFile);
    } catch (err) {
      throw new DaemonUsageError(
        `cannot read the token file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const token = contents.trim();
    if (token.length === 0) throw new DaemonUsageError('the token file is empty');
    return token;
  }
  const credDir = env['CREDENTIALS_DIRECTORY'];
  if (credDir !== undefined && credDir.length > 0) {
    try {
      const token = readFile(join(credDir, CREDENTIAL_NAME)).trim();
      if (token.length > 0) return token;
    } catch {
      /* credential not provided; fall through */
    }
  }
  const fromEnv = env[TOKEN_ENV]?.trim();
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined;
}

export const USAGE = `scramblesync — LowScramble headless sync daemon

Usage: scramblesync [options]

Options:
  --config-dir <dir>     config root (default: $XDG_CONFIG_HOME/scramblesync)
  --socket <path>        control socket / named pipe path (ADR-0004)
  --tailscale[=<port>]   also listen on this host's Tailscale IP (ADR-0007); requires a token
  --tailscale-port <n>   port for that listener (default 47433)
  --token-file <path>    file holding the bearer token (never pass the token itself as an argument)
  --log-level <level>    debug | info | warn | error   (default info)
  --bootstrap-keystore   create the encrypted keystore if it does not exist yet (first run)
  -h, --help             show this help
  -V, --version          print the daemon version, then its build stamp on a second line

Environment:
  SCRAMBLESYNC_CONFIG_DIR, SCRAMBLESYNC_SOCKET, SCRAMBLESYNC_TAILSCALE,
  SCRAMBLESYNC_TAILSCALE_PORT, SCRAMBLESYNC_LOG_LEVEL, SCRAMBLESYNC_TOKEN_FILE,
  SCRAMBLESYNC_TOKEN, SCRAMBLESYNC_SECRET_BACKEND, SCRAMBLESYNC_KEYSTORE_PASSPHRASE
`;
