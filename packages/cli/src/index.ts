#!/usr/bin/env node
/**
 * @lowscramble/cli — the headless control surface for the LowScramble daemon, and the PRIMARY
 * interface on a server with no display.
 *
 * A thin, typed client over the control API in `@lowscramble/ipc`: Unix socket / named pipe by
 * default (ADR-0004), Tailscale-bound TCP with a bearer token when `--host` is given (ADR-0007).
 * It holds no state, no config and no keys of its own — every decision belongs to the daemon.
 *
 *   lowscramble --help    for the full command list.
 */
import { main } from './main.js';

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // main() funnels every expected failure through its own reporter; reaching here means a bug.
    process.stderr.write(
      `lowscramble: unexpected failure: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
