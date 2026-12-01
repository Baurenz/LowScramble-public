import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  installerImageName,
  launcherScript,
  relaunchScript,
  startRelaunchHelper,
} from './updateRelaunch.js';

describe('installerImageName', () => {
  it('takes the process image from the installer path, Windows or POSIX separators', () => {
    assert.equal(
      installerImageName('C:\\Users\\x\\AppData\\Local\\lowscramble-desktop-updater\\pending\\LowScramble-Setup-0.4.2.exe'),
      'LowScramble-Setup-0.4.2',
    );
    assert.equal(installerImageName('/tmp/pending/LowScramble-Setup-0.4.2.exe'), 'LowScramble-Setup-0.4.2');
  });

  it('refuses anything that is not a plain .exe name', () => {
    assert.equal(installerImageName('C:\\x\\setup.msi'), undefined);
    assert.equal(installerImageName("C:\\x\\a';calc;'.exe"), undefined);
    assert.equal(installerImageName('C:\\x\\a b.exe'), undefined);
    assert.equal(installerImageName('C:\\x\\$(whoami).exe'), undefined);
    assert.equal(installerImageName('C:\\x\\.exe'), undefined);
  });
});

describe('relaunchScript', () => {
  const script = relaunchScript('LowScramble-Setup-0.4.2', 'LowScramble');

  it('waits for the installer to appear BEFORE it waits for it to finish', () => {
    const appear = script.indexOf('-not (Get-Process');
    const finish = script.indexOf('while ((Get-Process');
    assert.ok(appear >= 0 && finish > appear, 'appear-wait must come first');
  });

  it('runs the task only after both waits, and bounds both of them', () => {
    const run = script.indexOf('schtasks.exe /Run');
    assert.ok(run > script.indexOf('while ((Get-Process'));
    assert.equal(script.match(/\.AddSeconds\(90\)/g)?.length, 1);
    assert.equal(script.match(/\.AddMinutes\(15\)/g)?.length, 1);
  });

  it('carries the names as single-quoted literals', () => {
    assert.match(script, /\$image = 'LowScramble-Setup-0\.4\.2'/);
    assert.match(script, /\$task = 'LowScramble'/);
  });

  it('refuses to build a script around an unsafe name', () => {
    assert.throws(() => relaunchScript("x'; calc; '", 'LowScramble'));
    assert.throws(() => relaunchScript('LowScramble-Setup-0.4.2', "T'; calc; '"));
  });
});

describe('launcherScript', () => {
  const helper = relaunchScript('LowScramble-Setup-0.4.2', 'LowScramble');
  const launcher = launcherScript(helper);

  function embeddedCommand(): string {
    const m = /-EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(launcher);
    assert.ok(m?.[1], 'the helper must be passed as one base64 -EncodedCommand');
    return Buffer.from(m[1], 'base64').toString('utf16le');
  }

  it('starts the helper through WMI, so the app is not its parent', () => {
    assert.match(launcher, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  });

  it('hands over exactly the relaunch script, byte for byte', () => {
    assert.equal(embeddedCommand(), helper);
  });

  it('reports failure as a non-zero exit, so the caller falls back to the installer relaunch', () => {
    assert.match(launcher, /ReturnValue -eq 0\) \{ exit 0 \} else \{ exit 1 \}/);
    assert.match(launcher, /catch \{ exit 1 \}/);
  });

  it('puts nothing but a base64 blob inside the quoted command line', () => {
    const quoted = /CommandLine = '([^']*)'/.exec(launcher)?.[1] ?? '';
    assert.match(quoted, /^powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand [A-Za-z0-9+/=]+$/);
  });
});

describe('startRelaunchHelper', () => {
  it('declines an installer it cannot name safely, without starting anything', async () => {
    assert.equal(await startRelaunchHelper('C:\\x\\setup.msi', 'LowScramble'), false);
    assert.equal(await startRelaunchHelper('C:\\x\\a b.exe', 'LowScramble'), false);
  });

  it('declines an unsafe task name', async () => {
    assert.equal(await startRelaunchHelper('C:\\x\\LowScramble-Setup-0.4.2.exe', "T'; calc; '"), false);
  });
});
