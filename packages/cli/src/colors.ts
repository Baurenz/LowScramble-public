/**
 * Colour + table primitives.
 *
 * Two rules that keep the output honest:
 *  - Colour is opt-out by environment (`$NO_COLOR`) and auto-off when stdout is not a TTY, so
 *    piping into a file or `grep` never yields escape sequences.
 *  - Column widths are always computed from the *plain* text and styling is applied after
 *    padding, so colour can never shift alignment.
 */

export type Style = (s: string) => string;

export interface Colors {
  enabled: boolean;
  bold: Style;
  dim: Style;
  red: Style;
  green: Style;
  yellow: Style;
  blue: Style;
  cyan: Style;
  magenta: Style;
  plain: Style;
}

const identity: Style = (s) => s;
const wrap = (open: string, close: string): Style => (s) => (s === '' ? s : `\u001b[${open}m${s}\u001b[${close}m`);

export function makeColors(enabled: boolean): Colors {
  if (!enabled) {
    return {
      enabled: false,
      bold: identity,
      dim: identity,
      red: identity,
      green: identity,
      yellow: identity,
      blue: identity,
      cyan: identity,
      magenta: identity,
      plain: identity,
    };
  }
  return {
    enabled: true,
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    red: wrap('31', '39'),
    green: wrap('32', '39'),
    yellow: wrap('33', '39'),
    blue: wrap('34', '39'),
    cyan: wrap('36', '39'),
    magenta: wrap('35', '39'),
    plain: identity,
  };
}

export interface ColorDecision {
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
  /** `--no-color` / an explicit `--color`; wins over everything else. */
  override?: boolean | undefined;
}

/**
 * Colour when: not explicitly disabled, stdout is a TTY, and `$NO_COLOR` is unset/empty
 * (no-color.org: "present and not an empty string" means disable).
 */
export function shouldColor({ isTTY, env, override }: ColorDecision): boolean {
  if (override !== undefined) return override;
  const noColor = env['NO_COLOR'];
  if (noColor !== undefined && noColor !== '') return false;
  return isTTY;
}

export type Align = 'l' | 'r';

/**
 * Strip C0/C1 control characters (ESC, CR, backspace, OSC/CSI introducers, …) from a string before
 * it is printed.
 *
 * Daemon-supplied text — vault names, folder paths, and above all **conflict paths taken verbatim
 * from filenames in a shared cloud vault** — reaches the operator's TTY through the formatters. A
 * crafted name or filename containing `ESC[2J…` could clear the screen and paint a fake "all clear"
 * over a real error, or drive OSC title/clipboard sequences (CWE-150). We sanitise the *data* here,
 * before the CLI wraps it in its own SGR colours, so the only escape sequences that ever reach the
 * terminal are the ones this CLI added itself.
 */
export function sanitizeText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

export interface Cell {
  text: string;
  style?: Style;
}

export function cell(text: string, style?: Style): Cell {
  const clean = sanitizeText(text);
  return style === undefined ? { text: clean } : { text: clean, style };
}

/**
 * Render an aligned table. Returns `''` for an empty body so callers can print their own
 * "nothing here" line instead of a lonely header.
 */
export function renderTable(
  header: readonly string[],
  rows: readonly Cell[][],
  colors: Colors,
  align: readonly Align[] = [],
): string {
  if (rows.length === 0) return '';
  let cols = header.length;
  for (const r of rows) cols = Math.max(cols, r.length);

  const widths: number[] = [];
  for (let i = 0; i < cols; i++) {
    let w = (header[i] ?? '').length;
    for (const r of rows) w = Math.max(w, (r[i]?.text ?? '').length);
    widths[i] = w;
  }

  const pad = (text: string, i: number): string => {
    const w = widths[i] ?? 0;
    return align[i] === 'r' ? text.padStart(w) : text.padEnd(w);
  };

  const lines: string[] = [];
  lines.push(
    header
      .map((h, i) => colors.dim(pad(h.toUpperCase(), i)))
      .join('  ')
      .replace(/\s+$/, ''),
  );
  for (const r of rows) {
    const parts: string[] = [];
    for (let i = 0; i < cols; i++) {
      const c = r[i] ?? { text: '' };
      const padded = pad(c.text, i);
      parts.push(c.style ? c.style(padded) : padded);
    }
    // Trailing padding on the last column is pure noise — strip it (after styling, which is why
    // this is a regex on the joined line rather than a `.trimEnd()` on the cell).
    lines.push(parts.join('  ').replace(/[ \t]+$/, ''));
  }
  return lines.join('\n');
}

/** Two-column "label: value" block used by `status`. */
export function renderFields(fields: readonly (readonly [string, string])[], colors: Colors): string {
  const width = fields.reduce((m, [k]) => Math.max(m, k.length), 0);
  return fields.map(([k, v]) => `${colors.dim(k.padEnd(width))}  ${v}`).join('\n');
}
