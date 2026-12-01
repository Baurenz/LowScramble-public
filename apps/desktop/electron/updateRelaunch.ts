/**
 * Bringing the app back after a silent, unattended Windows update — without a UAC prompt.
 *
 * ## The problem
 *
 * The exe is `requireAdministrator` (electron-builder.yml: the machine backup's VSS snapshot needs
 * an elevated daemon, and the daemon is this app's child). NSIS's own "run after install"
 * (`--force-run`) starts the app with `StdUtils::ExecShellAsUser`, i.e. as the *unelevated* desktop
 * user — and launching a `requireAdministrator` exe that way raises a UAC consent prompt. With
 * someone at the keyboard that is a click. For an update installed while nobody is there it is a
 * prompt that sits on the secure desktop until it times out, after which the app — and with it the
 * daemon, and every backup — stays down until the next login. That is the Run-key failure
 * `autostart.ts` already exists to avoid, reached by a different road.
 *
 * ## The way round
 *
 * `autostart.ts` registers a Scheduled Task (`RunLevel=HighestAvailable`, `AllowStartOnDemand`)
 * that launches the app elevated and without a prompt. Running that task by hand — `schtasks /Run` —
 * is exactly as prompt-free as the logon trigger. So instead of the installer relaunching the app,
 * a small PowerShell process waits for the installer to finish and then runs the task. That process
 * is started through WMI rather than spawned directly — see {@link launcherScript} for why.
 *
 *  - It waits for the installer to APPEAR first. `quitAndInstall()` spawns the installer a moment
 *    after this helper starts; a helper that only waited for it to disappear would find "nothing
 *    running", fire at once, and start the OLD build while the installer is still replacing it.
 *  - Both waits are bounded, so a helper outliving a failed install cannot hang around for ever. On
 *    timeout it still runs the task: an app that comes back on the old version beats no app.
 *  - It is `--hidden` (the task's own arguments), like a login start: the restart is not a window
 *    popping up in front of whatever the owner is doing.
 *
 * The image name is interpolated into a script, and it comes from a file name the update feed
 * chose, so it is restricted to a conservative character set rather than escaped.
 */
import { spawn } from 'node:child_process';
import { basename } from 'node:path';

const SAFE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TASK = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

/** `LowScramble-Setup-0.4.2.exe` → `LowScramble-Setup-0.4.2`, or `undefined` for anything odd. */
export function installerImageName(installerPath: string): string | undefined {
  const file = basename(installerPath.replace(/\\/g, '/'));
  if (!/\.exe$/i.test(file)) return undefined;
  const image = file.slice(0, -'.exe'.length);
  return SAFE_IMAGE.test(image) ? image : undefined;
}

/** The helper's script. Exported for the test — the order of the two waits is the whole point. */
export function relaunchScript(image: string, taskName: string): string {
  if (!SAFE_IMAGE.test(image)) throw new Error('unsafe installer image name');
  if (!SAFE_TASK.test(taskName)) throw new Error('unsafe task name');
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$image = '${image}'`,
    `$task = '${taskName}'`,
    // 1. The installer is spawned just after this helper — wait for it to exist.
    '$until = (Get-Date).AddSeconds(90)',
    'while (-not (Get-Process -Name $image) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 500 }',
    // 2. …then for it to finish. Generous: it replaces a whole Electron app on a possibly slow disk.
    '$until = (Get-Date).AddMinutes(15)',
    'while ((Get-Process -Name $image) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 1 }',
    'Start-Sleep -Seconds 2',
    '& schtasks.exe /Run /TN $task | Out-Null',
  ].join('\n');
}

const POWERSHELL_FLAGS = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden'] as const;

/** `-EncodedCommand`: no quoting layer between this string and PowerShell to get wrong. */
function encodeCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * The script that STARTS the helper — and the reason it is a separate script.
 *
 * A helper spawned straight from the app would be a descendant of the app, and that costs it twice:
 *
 *  1. **The installer's "close the running app" step can take it down with the app.** NSIS stops the
 *     old build by process, and a tree-wide kill reaches every descendant.
 *  2. **The task would never run.** The logon task started the app, and Task Scheduler keeps a task
 *     "running" while anything in its job object lives — a descendant helper included. Its own
 *     `schtasks /Run` would then hit the task's `IgnoreNew` policy and do nothing, which is exactly
 *     the silent "the app never came back" this file exists to prevent.
 *
 * Asking WMI to create the process makes `WmiPrvSE.exe` its parent: outside the app's tree and
 * outside the task's job. Verified on Windows 11 (the helper reports `parent=WmiPrvSE.exe`, in the
 * interactive session). The command line it hands over is base64 and the names inside it are
 * allow-listed, so nothing in it needs escaping.
 */
export function launcherScript(helperScript: string): string {
  const commandLine = ['powershell.exe', ...POWERSHELL_FLAGS, '-EncodedCommand', encodeCommand(helperScript)].join(
    ' ',
  );
  return [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${commandLine}' }`,
    '  if ($r.ReturnValue -eq 0) { exit 0 } else { exit 1 }',
    '} catch { exit 1 }',
  ].join('\n');
}

/** How long the launcher may take to hand the helper to WMI — it normally needs about a second. */
const LAUNCH_TIMEOUT_MS = 15_000;

/**
 * Start the helper. Resolves whether WMI confirmed it was created — a `false` means the caller must
 * fall back to the installer's own relaunch rather than leave the app without one.
 */
export function startRelaunchHelper(installerPath: string, taskName: string): Promise<boolean> {
  const image = installerImageName(installerPath);
  if (image === undefined) return Promise.resolve(false);
  let launcher: string;
  try {
    launcher = launcherScript(relaunchScript(image, taskName));
  } catch {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn('powershell.exe', [...POWERSHELL_FLAGS, '-EncodedCommand', encodeCommand(launcher)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        child.kill();
        resolve(false);
      }, LAUNCH_TIMEOUT_MS);
      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}
