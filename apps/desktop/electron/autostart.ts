import { app } from 'electron';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * "Launch at login", per platform.
 *
 * macOS / Windows : `app.setLoginItemSettings` — supported natively.
 * Linux           : Electron's API is a **no-op**, so we own the XDG autostart entry ourselves:
 *                   `$XDG_CONFIG_HOME/autostart/lowscramble.desktop` (default `~/.config`).
 */

const DESKTOP_FILE = 'lowscramble.desktop';

function linuxAutostartDir(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  return join(xdg && xdg.length > 0 ? xdg : join(homedir(), '.config'), 'autostart');
}

function linuxAutostartPath(): string {
  return join(linuxAutostartDir(), DESKTOP_FILE);
}

/**
 * The command the .desktop entry runs.
 *
 * Packaged  : the AppImage/deb executable itself (`process.execPath`).
 * Dev       : Electron + this project — useful for testing the toggle, and harmless if the repo
 *             later moves (the entry simply fails to start and can be re-written).
 */
function autostartExec(): string {
  const quote = (s: string): string => `"${s.replace(/"/g, '\\"')}"`;
  if (app.isPackaged) return `${quote(process.execPath)} --hidden`;
  const appPath = app.getAppPath();
  return `${quote(process.execPath)} ${quote(appPath)} --hidden`;
}

function desktopFileContents(): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=LowScramble',
    'Comment=End-to-end-encrypted sync & backup for Scramble Cloud',
    `Exec=${autostartExec()}`,
    'Icon=lowscramble',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    'StartupNotify=false',
    '',
  ].join('\n');
}

export function getAutostart(): boolean {
  if (process.platform === 'linux') return existsSync(linuxAutostartPath());
  return app.getLoginItemSettings().openAtLogin;
}

export function setAutostart(enabled: boolean): boolean {
  if (process.platform === 'linux') {
    const dir = linuxAutostartDir();
    const target = linuxAutostartPath();
    if (!enabled) {
      rmSync(target, { force: true });
      return false;
    }
    mkdirSync(dir, { recursive: true });
    // Write + rename so a crash mid-write can never leave a truncated entry behind.
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, desktopFileContents(), { mode: 0o644 });
    chmodSync(tmp, 0o644);
    renameSync(tmp, target);
    return true;
  }

  app.setLoginItemSettings({
    openAtLogin: enabled,
    // Start into the tray, not with a window in the user's face.
    openAsHidden: process.platform === 'darwin',
    ...(process.platform === 'win32' ? { args: ['--hidden'] } : {}),
  });
  return app.getLoginItemSettings().openAtLogin;
}
