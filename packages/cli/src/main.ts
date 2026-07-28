/**
 * Process wiring + the single error-rendering funnel. Everything interesting lives in
 * `args.ts` (pure parsing), `format.ts` (pure rendering) and `run.ts` (I/O).
 */
import { createRequire } from 'node:module';
import { parseCli } from './args.js';
import { makeColors, shouldColor } from './colors.js';
import { connect } from './connect.js';
import { CliError, EXIT_FAILED, EXIT_OK, EXIT_USAGE } from './errors.js';
import { renderHelp } from './help.js';
import { Prompter } from './prompt.js';
import { execute, makeIo } from './run.js';

export function cliVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json') as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  // Colour has to be decided before parsing, so that a *usage* error is rendered correctly too.
  let color = shouldColor({ isTTY: process.stdout.isTTY === true, env: process.env });
  let json = false;
  const prompter = new Prompter({ input: process.stdin, output: process.stderr });

  try {
    const { plan, global } = parseCli(argv, { cwd: process.cwd(), env: process.env });
    json = global.json;
    color = shouldColor({
      isTTY: process.stdout.isTTY === true,
      env: process.env,
      override: global.color,
    });
    // Structured output and ANSI escapes do not mix.
    if (json) color = false;

    const io = makeIo({ stdout: process.stdout, stderr: process.stderr, color, json });

    // Answered locally — never dial the daemon (and never prompt for a token) just to print text.
    if (plan.kind === 'help') {
      io.out(renderHelp(plan.topic, io.colors));
      return EXIT_OK;
    }
    if (plan.kind === 'version') {
      const version = cliVersion();
      io.out(json ? JSON.stringify({ version }, null, 2) : version);
      return EXIT_OK;
    }

    const { client, target } = await connect({
      global,
      env: process.env,
      promptToken: () =>
        prompter.secret(`Bearer token for ${global.host}: `),
    });

    return await execute(plan, { client, target, prompter, io, global, version: cliVersion() });
  } catch (err) {
    return report(err, color, json);
  } finally {
    prompter.close();
  }
}

function report(err: unknown, color: boolean, json: boolean): number {
  const c = makeColors(color);
  const cliErr = err instanceof CliError ? err : undefined;
  const message = err instanceof Error ? err.message : String(err);
  const code = cliErr?.code ?? 'internal';
  const exitCode = cliErr?.exitCode ?? EXIT_FAILED;

  if (json) {
    // Mirrors the wire shape so scripts can parse failures the same way they parse the daemon's.
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code, message } }, null, 2)}\n`);
    return exitCode;
  }

  process.stderr.write(`${c.red('error')}  ${message}\n`);
  if (cliErr?.hint !== undefined) process.stderr.write(`${c.dim(cliErr.hint)}\n`);
  if (exitCode === EXIT_USAGE && cliErr?.hint === undefined) {
    process.stderr.write(`${c.dim('run `lowscramble --help`')}\n`);
  }
  if (cliErr === undefined && err instanceof Error && err.stack !== undefined && process.env['SCRAMBLESYNC_DEBUG']) {
    process.stderr.write(`${c.dim(err.stack)}\n`);
  }
  return exitCode === EXIT_OK ? EXIT_FAILED : exitCode;
}
