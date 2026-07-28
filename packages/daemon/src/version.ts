import { createRequire } from 'node:module';

/** Version reported by `status` and `--version`, read from this package's own `package.json`. */
export function daemonVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json') as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const DAEMON_VERSION = daemonVersion();
