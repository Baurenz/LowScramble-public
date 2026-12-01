import { app } from 'electron';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * "Launch at login", per platform.
 *
 * macOS           : `app.setLoginItemSettings` — supported natively.
 * Windows         : a Scheduled Task (elevated, no UAC prompt at logon) — see the block below.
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

// ── Windows: a Scheduled Task, not the Run key ───────────────────────────────────────────────────
//
// The app's manifest is `requireAdministrator` (electron-builder.yml: the machine backup's VSS
// snapshot needs an elevated daemon, and the daemon is this app's child). A Run-key entry for an
// exe like that makes Windows raise a UAC consent prompt at EVERY login — so "starts by itself when
// I turn the computer on" was impossible, and a backup tool that waits for a human to click Yes is
// not a backup tool. A Scheduled Task with `RunLevel=HighestAvailable` and a logon trigger is the
// supported way to launch an elevated program at logon with NO prompt: the one-time consent is the
// UAC click that created the task (this process is elevated, so it can). Interactive token, so the
// tray icon lands on the user's own desktop (a service would not — see CODEBASE.md "drive-letter").

export const WIN_TASK_NAME = 'LowScramble';
const WIN_MARKER = 'autostart-initialised';

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Task Scheduler XML. Exported for the test — the settings below are the whole point of it. */
export function windowsTaskXml(input: { user: string; exe: string; args: string; workingDir: string }): string {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo><Description>Starts LowScramble (encrypted sync and backup) at logon.</Description></RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${xmlEscape(input.user)}</UserId>`,
    // Let the network and Tailscale come up first — the daemon's first act is to talk to Scramble.
    '      <Delay>PT20S</Delay>',
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xmlEscape(input.user)}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>HighestAvailable</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    // A laptop on battery is exactly when a backup tool must still start; the task defaults forbid it.
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    // Default is "kill after 72 h" — this is a long-running tray app.
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <RestartOnFailure><Interval>PT1M</Interval><Count>5</Count></RestartOnFailure>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(input.exe)}</Command>`,
    `      <Arguments>${xmlEscape(input.args)}</Arguments>`,
    // A defined working directory: a child that inherits an unreadable one dies in `process.cwd()`.
    `      <WorkingDirectory>${xmlEscape(input.workingDir)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

function schtasks(args: string[]): boolean {
  try {
    execFileSync('schtasks.exe', args, { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

/** Whether the logon task is registered — also what an unattended update relaunches through. */
export function windowsTaskExists(): boolean {
  return schtasks(['/Query', '/TN', WIN_TASK_NAME]);
}

function windowsMarkerPath(): string {
  return join(app.getPath('userData'), WIN_MARKER);
}

/** Register (or refresh) the logon task. Needs an elevated process; returns false when it could not. */
function registerWindowsTask(): boolean {
  if (!app.isPackaged) return false; // a dev tree's Electron binary is not something to autostart
  const user = `${process.env['USERDOMAIN'] ?? ''}\\${process.env['USERNAME'] ?? ''}`.replace(/^\\/, '');
  if (user === '' || user === '\\') return false;
  const xml = windowsTaskXml({
    user,
    exe: process.execPath,
    args: '--hidden',
    workingDir: dirname(process.execPath),
  });
  const file = join(tmpdir(), `lowscramble-task-${process.pid}.xml`);
  try {
    // schtasks reads UTF-16 LE with a BOM reliably; UTF-8 with a non-ASCII user name does not.
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
    const ok = schtasks(['/Create', '/TN', WIN_TASK_NAME, '/XML', file, '/F']);
    if (ok) {
      // The old Run-key entry would raise a UAC prompt at login next to the task — remove it.
      app.setLoginItemSettings({ openAtLogin: false });
    }
    return ok;
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * Called on every launch. First run on Windows turns "start at login" ON (a backup tool that needs
 * a human to start it is the failure this product exists to prevent) and records that it did, so a
 * later explicit "off" in Settings is never overridden. After that it only refreshes the task so it
 * follows the exe when an update or reinstall moves it.
 */
export function ensureAutostartOnLaunch(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  try {
    const marker = windowsMarkerPath();
    if (!existsSync(marker)) {
      registerWindowsTask();
      writeFileSync(marker, new Date().toISOString());
      return;
    }
    if (windowsTaskExists()) registerWindowsTask();
  } catch {
    /* autostart is a convenience — never stop the app from starting over it */
  }
}

export function getAutostart(): boolean {
  if (process.platform === 'linux') return existsSync(linuxAutostartPath());
  if (process.platform === 'win32') return windowsTaskExists();
  return app.getLoginItemSettings().openAtLogin;
}

export function setAutostart(enabled: boolean): boolean {
  if (process.platform === 'win32') {
    if (enabled) {
      registerWindowsTask();
    } else {
      schtasks(['/Delete', '/TN', WIN_TASK_NAME, '/F']);
      app.setLoginItemSettings({ openAtLogin: false });
    }
    try {
      writeFileSync(windowsMarkerPath(), new Date().toISOString());
    } catch {
      /* best effort */
    }
    return windowsTaskExists();
  }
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
  });
  return app.getLoginItemSettings().openAtLogin;
}
