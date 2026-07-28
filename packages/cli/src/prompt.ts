/**
 * Interactive input.
 *
 * Hard rules, and the reason each exists:
 *  - **Secrets never touch argv.** `/proc/<pid>/cmdline` is world-readable on Linux, and shell
 *    history keeps a copy forever. Passphrases, passwords, 2FA codes and bearer tokens are read
 *    here or not at all.
 *  - **Prompts and echo go to stderr, never stdout.** `lowscramble ... --json` must stay pipe-clean
 *    even when it has to ask a question first.
 *  - **Echo is disabled** for secrets: the TTY is put in raw mode and each keystroke is consumed
 *    without being written back.
 *  - **Non-interactive still works**: with no TTY we read one line per prompt from stdin, so
 *    `printf '%s\n%s\n' "$pw" "$code" | lowscramble login me@example.com` is the scripting path —
 *    still no secret in argv.
 */
import { createInterface, type Interface } from 'node:readline';
import { UsageError } from './errors.js';

export interface PrompterOptions {
  input: NodeJS.ReadStream;
  /** Prompts and echoed characters go here — stderr, so stdout stays machine-readable. */
  output: NodeJS.WriteStream;
}

export class Prompter {
  private readonly input: NodeJS.ReadStream;
  private readonly output: NodeJS.WriteStream;
  private lines: AsyncIterator<string> | undefined;
  private rl: Interface | undefined;
  /** Set while the TTY is in raw mode, so `close()` can always put the terminal back. */
  private raw = false;

  constructor(opts: PrompterOptions) {
    this.input = opts.input;
    this.output = opts.output;
  }

  get interactive(): boolean {
    return this.input.isTTY === true;
  }

  /** A visible line of input (email, a typed confirmation). */
  async line(prompt: string): Promise<string> {
    if (!this.interactive) return this.nextPipedLine(prompt);
    return new Promise<string>((resolve, reject) => {
      const rl = createInterface({ input: this.input, output: this.output, terminal: true });
      this.rl = rl;
      rl.question(prompt, (answer) => {
        rl.close();
        this.rl = undefined;
        resolve(answer.trim());
      });
      rl.on('SIGINT', () => {
        rl.close();
        this.rl = undefined;
        this.output.write('\n');
        reject(new UsageError('cancelled'));
      });
    });
  }

  /** A secret: echo disabled, never logged, never stored anywhere but the request we send. */
  async secret(prompt: string): Promise<string> {
    if (!this.interactive) return this.nextPipedLine(prompt);
    return this.readHidden(prompt);
  }

  /** yes/no confirmation. Defaults to "no" — every caller of this is destructive. */
  async confirm(prompt: string): Promise<boolean> {
    const answer = (await this.line(`${prompt} [y/N] `)).toLowerCase();
    return answer === 'y' || answer === 'yes';
  }

  close(): void {
    // Leaving a terminal in raw mode would break the user's shell after we exit.
    if (this.raw && this.input.isTTY) {
      this.input.setRawMode(false);
      this.raw = false;
    }
    this.rl?.close();
    this.rl = undefined;
    if (this.lines !== undefined) {
      void this.lines.return?.();
      this.lines = undefined;
    }
  }

  /**
   * No TTY: consume exactly one line from stdin. The iterator is kept alive across prompts so a
   * multi-line pipe (password, then 2FA code) works.
   */
  private async nextPipedLine(prompt: string): Promise<string> {
    if (this.lines === undefined) {
      const rl = createInterface({ input: this.input, crlfDelay: Infinity });
      this.rl = rl;
      this.lines = rl[Symbol.asyncIterator]();
    }
    const next = await this.lines.next();
    if (next.done === true) {
      throw new UsageError(
        `no input available for: ${prompt.trim()}`,
        'stdin is not a terminal — pipe the value in (one per line), e.g. `printf \'%s\\n\' "$secret" | lowscramble ...`',
      );
    }
    return next.value.replace(/\r$/, '');
  }

  private readHidden(prompt: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const input = this.input;
      const output = this.output;
      let value = '';
      let settled = false;

      const cleanup = (): void => {
        input.removeListener('data', onData);
        input.removeListener('error', onError);
        if (input.isTTY) input.setRawMode(false);
        this.raw = false;
        input.pause();
      };
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        output.write('\n');
        fn();
      };
      const onError = (err: Error): void => finish(() => reject(err));
      const onData = (chunk: string): void => {
        for (const ch of chunk) {
          switch (ch) {
            case '\r':
            case '\n':
            case '\u0004': // Ctrl-D
              finish(() => resolve(value));
              return;
            case '\u0003': // Ctrl-C
              finish(() => reject(new UsageError('cancelled')));
              return;
            case '\u007f':
            case '\b':
              value = value.slice(0, -1);
              break;
            default:
              // Drop remaining control characters rather than smuggling them into a passphrase.
              if (ch >= ' ') value += ch;
          }
        }
      };

      output.write(prompt);
      input.setRawMode(true);
      this.raw = true;
      input.resume();
      input.setEncoding('utf8');
      input.on('data', onData);
      input.on('error', onError);
    });
  }
}

/**
 * Ask for a secret twice and require a match — used where a typo is unrecoverable (a new vault
 * passphrase: get it wrong and the vault's contents are gone with it).
 */
export async function secretTwice(
  prompter: Prompter,
  prompt: string,
  confirmPrompt: string,
): Promise<string> {
  const first = await prompter.secret(prompt);
  if (first === '') throw new UsageError('an empty passphrase is not allowed');
  if (!prompter.interactive) return first;
  const second = await prompter.secret(confirmPrompt);
  if (first !== second) throw new UsageError('the two entries did not match — nothing was created');
  return first;
}
