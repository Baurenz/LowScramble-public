/**
 * Resolve how to launch `scramble-cli` on this platform.
 *
 * On POSIX the npm global is an executable shim on PATH, so `spawn('scramble-cli', args)` just
 * works — the resolver returns the bare name and no prefix args, exactly as before.
 *
 * On **Windows** the npm global is a `scramble-cli.cmd` batch shim. `spawn` cannot launch it by
 * bare name (it only tries `.exe`/exact), and modern Node refuses to spawn a `.cmd`/`.bat` at all
 * without `shell: true`. Using a shell is not an option here: `scramble-cli login -u <email>` puts
 * a **user-controlled** value (the email) on the command line, and cmd.exe re-parses its arguments
 * — a shell would open an argument-injection hole. So instead the resolver finds the shim's real JS
 * entry (`…\node_modules\@scramble-cloud\cli\dist\npm\scramble-cli.js`, verified from the shim
 * itself) and runs it directly with the current Node/Electron binary — no shell, argv passed
 * straight to CreateProcess. When the daemon runs under Electron the child inherits
 * `ELECTRON_RUN_AS_NODE=1` (set by the desktop supervisor), so `process.execPath` behaves as Node.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface ScrambleCliLauncher {
  /** The executable to spawn. */
  binary: string;
  /** Fixed leading args to prepend before the operation's own args (empty on POSIX). */
  prefixArgs: string[];
}

export interface ResolveScrambleCliDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The Node/Electron binary to run a `.js` entry with. */
  execPath?: string;
  exists?: (path: string) => boolean;
}

/**
 * @param configured an explicit path from device settings (`scrambleCliPath`), or undefined. A
 *   configured path ending in `.js` is run via the Node/Electron binary; any other configured value
 *   is spawned directly (a real executable the operator vouched for).
 */
export function resolveScrambleCliLauncher(
  configured: string | undefined,
  deps: ResolveScrambleCliDeps = {},
): ScrambleCliLauncher {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const execPath = deps.execPath ?? process.execPath;
  const exists = deps.exists ?? existsSync;

  if (configured !== undefined && configured !== '') {
    if (configured.toLowerCase().endsWith('.js')) return { binary: execPath, prefixArgs: [configured] };
    return { binary: configured, prefixArgs: [] };
  }

  if (platform !== 'win32') return { binary: 'scramble-cli', prefixArgs: [] };

  const js = findWindowsScrambleCliJs(env, exists);
  if (js !== undefined) return { binary: execPath, prefixArgs: [js] };
  // Nothing found — fall back to the bare name so the failure is the honest "not found" rather than
  // silently doing nothing. (It will ENOENT, but only when scramble-cli genuinely isn't installed.)
  return { binary: 'scramble-cli', prefixArgs: [] };
}

/** Search PATH for the `scramble-cli.cmd` shim and derive its bundled JS entry. */
function findWindowsScrambleCliJs(env: NodeJS.ProcessEnv, exists: (path: string) => boolean): string | undefined {
  const rawPath = env['PATH'] ?? env['Path'] ?? env['path'] ?? '';
  for (const dir of rawPath.split(';')) {
    const d = dir.trim();
    if (d === '') continue;
    if (!exists(join(d, 'scramble-cli.cmd'))) continue;
    const js = join(d, 'node_modules', '@scramble-cloud', 'cli', 'dist', 'npm', 'scramble-cli.js');
    if (exists(js)) return js;
  }
  return undefined;
}
