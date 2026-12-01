import { useEffect, useState } from 'react';
import { Download, ExternalLink, Loader2, LogOut, RotateCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { FieldRow } from '@/components/primitives/Field';
import { Led } from '@/components/primitives/Led';
import { Panel, SectionLabel } from '@/components/primitives/Panel';
import { Slider } from '@/components/primitives/Slider';
import { DataRow } from '@/components/primitives/Readout';
import { buildSummary, VersionTag } from '@/components/primitives/VersionTag';
import { ConnectionForm } from '@/components/connection/ConnectionForm';
import { GeekMode } from '@/components/diagnostics/GeekMode';
import { TopBar } from '@/components/shell/TopBar';
import type { AppInfo } from '../../electron/bridge-api';
import { api } from '@/lib/api';
import { bridgeLabel, bridgeTone } from '@/lib/daemonState';
import { errorLine } from '@/lib/errors';
import { formatBytes, formatCount, UNKNOWN } from '@/lib/format';
import { readDeviceSettings, readGlobalSettings, type ReadDeviceSettings, type ReadGlobalSettings } from '@/lib/settings';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';
import type { ThemePref } from '@/lib/theme';

/** Matches core's `DEFAULT_QUOTA_CEILING_FRACTION`, expressed the way the slider works. */
const DEFAULT_DAY_PERCENT = 80;
/**
 * Floor for the day-size slider.
 *
 * Not 1 %: below roughly this, a day's plan is smaller than the smallest slice the daemon will
 * start, so every large folder would be held with nothing on offer but "not now" — a setting that
 * silently disables the feature it belongs to.
 */
const MIN_DAY_PERCENT = 5;
/** Fallback for the hint only, when the daemon has not reported a cap yet (ADR-0011's 70 GB). */
const DEFAULT_DAILY_CAP_BYTES = 70_000_000_000;

/**
 * Settings.
 *
 * Split by *who owns the value*, because that is the distinction that actually bites here: the
 * connection, the theme and the update preference belong to this window; device name, bandwidth,
 * auto-sync and the three external-binary paths belong to the daemon — and of those, two only take
 * hold when it restarts, which is why they get their own Save button and why the daemon reports
 * `restartRequired` rather than letting this screen guess.
 */
export function SettingsScreen(): React.JSX.Element {
  const status = useAppStore((s) => s.status);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const refresh = useAppStore((s) => s.refresh);

  const [device, setDevice] = useState<ReadDeviceSettings>({});
  const [global, setGlobal] = useState<ReadGlobalSettings>({});
  const [deviceName, setDeviceName] = useState('');
  const [bandwidth, setBandwidth] = useState('');
  const [autoSync, setAutoSync] = useState(false);
  /** Whole percent of the account's daily upload cap. Converted to a fraction only at save time. */
  const [dayPercent, setDayPercent] = useState(DEFAULT_DAY_PERCENT);
  const [launchAtLogin, setLaunchAtLogin] = useState(false);
  /** The daemon's three external-binary paths. Empty string means "resolve it from PATH". */
  const [rclonePath, setRclonePath] = useState('');
  const [scrambleCliPath, setScrambleCliPath] = useState('');
  const [resticPath, setResticPath] = useState('');
  const [info, setInfo] = useState<AppInfo | undefined>(undefined);
  const [autoCheckUpdates, setAutoCheckUpdates] = useState(true);
  const [autoInstallUpdates, setAutoInstallUpdates] = useState(true);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const updateState = useAppStore((s) => s.updateState);

  useEffect(() => {
    void (async () => {
      setLoading(true);
      const [settings, autostart, appInfo, autoCheck, autoInstall] = await Promise.all([
        api.settingsGet(),
        api.autostart.get(),
        api.app.info(),
        api.update.getAutoCheck(),
        api.update.getAutoInstall(),
      ]);
      setAutoCheckUpdates(autoCheck);
      setAutoInstallUpdates(autoInstall);
      if (settings.ok && settings.data !== undefined) {
        const read = readDeviceSettings(settings.data.device);
        setDevice(read);
        setGlobal(readGlobalSettings(settings.data.global));
        setDeviceName(read.deviceName ?? '');
        setBandwidth(read.bandwidthKiBps === undefined ? '' : String(read.bandwidthKiBps));
        setAutoSync(read.autoSyncEnabled ?? false);
        setDayPercent(
          read.quotaCeilingFraction === undefined
            ? DEFAULT_DAY_PERCENT
            : Math.round(read.quotaCeilingFraction * 100),
        );
        setRclonePath(read.rclonePath ?? '');
        setScrambleCliPath(read.scrambleCliPath ?? '');
        setResticPath(read.resticPath ?? '');
      }
      setLaunchAtLogin(autostart);
      setInfo(appInfo);
      setLoading(false);
    })();
  }, []);

  const saveDeviceSettings = async (): Promise<void> => {
    setSaving(true);
    try {
      const trimmed = bandwidth.trim();
      const parsed = trimmed === '' ? null : Number.parseInt(trimmed, 10);
      if (parsed !== null && (!Number.isInteger(parsed) || parsed < 0)) {
        toast.error('The bandwidth limit must be a whole number of KiB/s, or blank for no limit.');
        return;
      }
      const res = await api.settingsSet({
        ...(deviceName.trim() !== '' ? { deviceName: deviceName.trim() } : {}),
        bandwidthKiBps: parsed,
        autoSyncEnabled: autoSync,
        launchAtLogin,
        quotaCeilingFraction: dayPercent / 100,
      });
      if (!res.ok) {
        toast.error(errorLine(res.error));
        return;
      }
      // "Saved" and "in effect" are different facts, and the daemon is the only one that knows
      // which fields it could apply live. Saying only "Settings saved." for a field that needs a
      // restart is the same silent lie this op used to tell by dropping fields it did not know.
      const pending = res.data?.restartRequired ?? [];
      toast.success(
        pending.length > 0
          ? `Settings saved. ${pending.join(', ')} takes effect when the daemon restarts.`
          : 'Settings saved.',
      );
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  /**
   * Save the three binary paths as their own action, not as part of "Save device settings".
   *
   * Deliberately separate: two of the three only take hold when the daemon restarts, so bundling
   * them with the live settings would make one Save button mean two different things. `''` is sent
   * as `null` — the wire spelling of "resolve it from PATH", which is the ABSENCE of the setting
   * rather than an empty path.
   */
  const saveToolPaths = async (): Promise<void> => {
    setSaving(true);
    try {
      const res = await api.settingsSet({
        rclonePath: rclonePath.trim() === '' ? null : rclonePath.trim(),
        scrambleCliPath: scrambleCliPath.trim() === '' ? null : scrambleCliPath.trim(),
        resticPath: resticPath.trim() === '' ? null : resticPath.trim(),
      });
      if (!res.ok) {
        toast.error(errorLine(res.error));
        return;
      }
      const pending = res.data?.restartRequired ?? [];
      toast.success(
        pending.length > 0
          ? `Tool paths saved. ${pending.join(', ')} takes effect when the daemon restarts.`
          : 'Tool paths saved.',
      );
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const toggleAutostart = async (next: boolean): Promise<void> => {
    try {
      setLaunchAtLogin(await api.autostart.set(next));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not change the login item.');
    }
  };

  const toggleAutoCheckUpdates = async (next: boolean): Promise<void> => {
    try {
      setAutoCheckUpdates(await api.update.setAutoCheck(next));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not change the update setting.');
    }
  };

  const toggleAutoInstallUpdates = async (next: boolean): Promise<void> => {
    try {
      setAutoInstallUpdates(await api.update.setAutoInstall(next));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not change the update setting.');
    }
  };

  const handleUpdateInstall = async (): Promise<void> => {
    setInstallingUpdate(true);
    try {
      const res = await api.update.install();
      if (!res.ok) toast.error(res.error ?? 'Could not install the update.');
      // On an auto platform a successful call quits the app, so there is nothing to say. On a
      // manual one it opened a browser tab, which is worth confirming.
      else if (updateState?.installCapability === 'manual') toast.success('Opened the release page.');
    } finally {
      setInstallingUpdate(false);
    }
  };

  const bandwidthHint =
    bandwidth.trim() === ''
      ? 'No limit — transfers use whatever the link gives them.'
      : `About ${formatBytes(Number.parseInt(bandwidth, 10) * 1024)}/s across all folders.`;

  /**
   * Stated in real bytes against the real cap, because a bare percentage is not a decision anyone
   * can make. The cap comes from the daemon's own account figure when it has one, and the note
   * below says plainly why the remaining share is not simply spare.
   */
  /**
   * One line for the whole updater. `undefined` and `idle` read as "checking" on purpose: the first
   * check fires at app start, so those two states are what a freshly-opened Settings screen sees a
   * few hundred milliseconds before the real answer arrives — and "Up to date" would be a guess.
   */
  const updateStatusLabel = ((): string => {
    switch (updateState?.status) {
      case undefined:
      case 'idle':
      case 'checking':
        return 'Checking for updates…';
      case 'not-available':
        return info === undefined ? 'Up to date' : `Up to date (v${info.version})`;
      case 'available':
        return `Update available: v${updateState.version ?? '?'}`;
      case 'downloading':
        return `Downloading update… ${String(updateState.progressPercent ?? 0)}%`;
      case 'downloaded':
        return updateState.autoInstall && updateState.installCapability === 'auto'
          ? `Update ready: v${updateState.version ?? '?'} — installs by itself when nothing is running`
          : `Update ready: v${updateState.version ?? '?'}`;
      case 'error':
        return updateState.error ?? 'Update check failed.';
    }
  })();
  const updateActionable = updateState?.status === 'available' || updateState?.status === 'downloaded';

  const capBytes = status?.upload?.capBytes ?? DEFAULT_DAILY_CAP_BYTES;
  const daySizeHint =
    `About ${formatBytes((capBytes * dayPercent) / 100)} of the account's ` +
    `${formatBytes(capBytes)} daily upload allowance. The rest is deliberately left alone: ` +
    'another device or Scramble’s own apps spend from the same allowance.';

  return (
    <>
      <TopBar
        title="Settings"
        subtitle={`Connection and appearance are local to this window. The rest applies to ${status?.host ?? 'the daemon'}.`}
        actions={
          <Button size="sm" className="h-7 text-xs" disabled={saving || loading} onClick={() => void saveDeviceSettings()}>
            {saving ? <Loader2 className="size-3 animate-spin" /> : null}
            Save changes
          </Button>
        }
      />

      <div className="max-w-3xl space-y-6 p-6">
        {/* ── connection ──────────────────────────────────────────────────── */}
        <section className="space-y-3">
          <SectionLabel>Connection</SectionLabel>
          <Panel className="p-4">
            <ConnectionForm compact />
          </Panel>
        </section>

        {/* ── this device ─────────────────────────────────────────────────── */}
        <section className="space-y-3">
          <SectionLabel>This device</SectionLabel>
          <Panel className="divide-line divide-y px-4">
            <FieldRow
              label="Device name"
              htmlFor="device-name"
              description="How this machine appears in the account's device list. It never carries any local path."
              control={
                <Input
                  id="device-name"
                  value={deviceName}
                  onChange={(event) => setDeviceName(event.target.value)}
                  placeholder={status?.host ?? 'this device'}
                  className="numeric h-7 w-48 text-xs"
                  autoComplete="off"
                  spellCheck={false}
                />
              }
            />
            <FieldRow
              label="Bandwidth limit"
              htmlFor="bandwidth"
              description={bandwidthHint}
              control={
                <div className="flex items-center gap-1.5">
                  <Input
                    id="bandwidth"
                    value={bandwidth}
                    onChange={(event) => setBandwidth(event.target.value)}
                    placeholder="unlimited"
                    inputMode="numeric"
                    className="numeric h-7 w-24 text-xs"
                    autoComplete="off"
                  />
                  <span className="text-ink-3 text-2xs">KiB/s</span>
                </div>
              }
            />
            <FieldRow
              label="Size of a day"
              htmlFor="day-size"
              description={daySizeHint}
              control={
                <div className="flex items-center gap-2">
                  <Slider
                    id="day-size"
                    value={dayPercent}
                    min={MIN_DAY_PERCENT}
                    max={100}
                    step={5}
                    aria-label="Share of the daily upload allowance LowScramble may plan into"
                    onChange={setDayPercent}
                    className="w-36"
                  />
                  <span className="numeric text-ink-2 w-9 text-right text-xs">{dayPercent}%</span>
                </div>
              }
            />
            <FieldRow
              label="Sync automatically"
              htmlFor="auto-sync"
              description="Runs folders on the daemon's schedule. Off means nothing moves until you press Sync."
              control={<Switch id="auto-sync" checked={autoSync} onCheckedChange={setAutoSync} />}
            />
            <FieldRow
              label="Launch at login"
              htmlFor="launch-at-login"
              description="Starts this window minimised to the tray when you log in to this computer."
              control={
                <Switch
                  id="launch-at-login"
                  checked={launchAtLogin}
                  onCheckedChange={(next) => void toggleAutostart(next)}
                />
              }
            />
          </Panel>
        </section>

        {/* ── appearance ──────────────────────────────────────────────────── */}
        <section className="space-y-3">
          <SectionLabel>Appearance</SectionLabel>
          <Panel className="px-4">
            <FieldRow
              label="Theme"
              description="System follows this computer's light/dark setting."
              control={
                <div className="flex items-center gap-1">
                  {(['system', 'light', 'dark'] as const).map((option: ThemePref) => (
                    <button
                      key={option}
                      type="button"
                      aria-pressed={theme === option}
                      onClick={() => setTheme(option)}
                      className={cn(
                        'rounded-sm border px-2 py-1 text-2xs capitalize transition-colors',
                        theme === option
                          ? 'border-signal/50 bg-signal-wash text-signal'
                          : 'border-line text-ink-2 hover:bg-surface-2',
                      )}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              }
            />
          </Panel>
        </section>

        {/* ── the daemon's own tools ──────────────────────────────────────── */}
        <section className="space-y-3">
          <SectionLabel>Tools on the daemon</SectionLabel>
          <Panel className="space-y-1 p-4">
            <ToolPathRow
              label="rclone binary"
              value={rclonePath}
              onChange={setRclonePath}
              hint="Absolute path on the daemon host. Blank resolves it from PATH. Takes effect when the daemon restarts."
            />
            <ToolPathRow
              label="scramble-cli binary"
              value={scrambleCliPath}
              onChange={setScrambleCliPath}
              hint="Absolute path on the daemon host. Blank resolves it from PATH. Takes effect when the daemon restarts."
            />
            <ToolPathRow
              label="restic binary"
              value={resticPath}
              onChange={setResticPath}
              hint="Absolute path on the daemon host, for machine restore points. Blank resolves it from PATH — which a service manager's PATH often cannot. Applies to the next backup run, no restart needed."
            />
            <div className="flex items-center gap-2 pt-1">
              <Button size="xs" disabled={saving} onClick={() => void saveToolPaths()}>
                {saving ? <Loader2 className="size-3 animate-spin" /> : null} Save tool paths
              </Button>
            </div>
            <dl className="border-line border-t pt-2">
              <DataRow label="rclone version" value={status?.rclone.version ?? UNKNOWN} />
              <DataRow label="rclone rc endpoint" value={status?.rclone.rcUrl ?? 'not running'} />
            </dl>
            <p className="text-ink-3 pt-2 text-2xs leading-relaxed">
              These are the daemon's own configuration on {status?.host ?? 'the daemon host'}, not this
              window's — the paths have to make sense on <em>that</em> machine, which may not be this one.
            </p>
          </Panel>
        </section>

        {/* ── diagnostics ─────────────────────────────────────────────────── */}
        <section className="space-y-3">
          <SectionLabel>Diagnostics</SectionLabel>
          <Panel className="space-y-3 p-4">
            <div className="flex items-center gap-2">
              <Led tone={bridgeTone(status)} size={7} />
              <span className="text-ink text-xs">
                {status?.bridge.condition === 'upstream-down'
                  ? 'Scramble Cloud is down — the bridge itself is fine'
                  : `Bridge ${bridgeLabel(status).toLowerCase()}`}
              </span>
              <span className="numeric text-ink-3 text-2xs">{status?.bridge.url ?? ''}</span>
              <Button
                size="xs"
                variant="secondary"
                className="ml-auto"
                onClick={() => {
                  void (async () => {
                    const res = await api.bridgeRestart();
                    if (!res.ok) toast.error(errorLine(res.error));
                    else toast.success('Bridge restarting.');
                    await refresh();
                  })();
                }}
              >
                <RotateCw className="size-3" /> Restart bridge
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-ink-3 text-2xs">
                Restarting the daemon waits for any active sync to finish first, then it comes back
                on its own — safe to use any time, including mid-sync.
              </span>
              <Button
                size="xs"
                variant="secondary"
                className="ml-auto shrink-0"
                onClick={() => {
                  void (async () => {
                    const res = await api.daemonShutdown();
                    if (!res.ok) toast.error(errorLine(res.error));
                    else if (res.data?.accepted === false) toast.error('A restart is already in progress.');
                    else toast.success('Daemon restarting — it will drain any active sync first.');
                  })();
                }}
              >
                <RotateCw className="size-3" /> Restart daemon (safe)
              </Button>
            </div>
            {status?.bridge.lastError !== undefined ? (
              <p
                className={
                  status.bridge.condition === 'upstream-down'
                    ? 'selectable text-state-warn text-2xs'
                    : 'selectable text-state-error text-2xs'
                }
              >
                {status.bridge.lastError}
              </p>
            ) : null}
            <dl className="border-line border-t pt-2">
              <DataRow label="Bridge restarts" value={formatCount(status?.bridge.restarts)} />
              <DataRow
                label="Default sync interval"
                value={global.syncIntervalSeconds === undefined ? UNKNOWN : `${global.syncIntervalSeconds} s`}
              />
              <DataRow label="Vaults in synced settings" value={formatCount(global.vaultCount)} />
            </dl>
          </Panel>
          <GeekMode />
        </section>

        {/* ── account & about ─────────────────────────────────────────────── */}
        <section className="space-y-3">
          <SectionLabel>Account and versions</SectionLabel>
          <Panel className="space-y-3 p-4">
            <dl>
              <DataRow label="Signed in as" value={status?.account?.email ?? 'not signed in'} />
              <DataRow label="Plan" value={status?.account?.plan ?? UNKNOWN} />
              <DataRow
                label="Storage"
                value={
                  status?.account?.usedBytes === undefined
                    ? UNKNOWN
                    : `${formatBytes(status.account.usedBytes)} of ${formatBytes(status.account.quotaBytes)}`
                }
              />
              {/*
                Two artefacts, one version number each — and since every workspace now ships the
                SAME number, these two rows will usually read identically. That is the point: when
                they do NOT, something is genuinely mismatched. Which build each one is lives
                behind the hover, because the number alone can no longer tell them apart.
              */}
              <DataRow
                label="Daemon"
                value={
                  status === undefined ? (
                    UNKNOWN
                  ) : (
                    <span className="inline-flex items-baseline gap-1">
                      <VersionTag label="Daemon" version={status.version} build={status.build} />
                      <span>
                        · {status.platform} · {status.host}
                      </span>
                    </span>
                  )
                }
              />
              <DataRow
                label="Desktop app"
                value={
                  info === undefined ? (
                    UNKNOWN
                  ) : (
                    <span className="inline-flex items-baseline gap-1">
                      <VersionTag label="Desktop app" version={info.version} build={info.build} />
                      <span>
                        · Electron {info.electron} · Chromium {info.chrome} · Node {info.node}
                      </span>
                    </span>
                  )
                }
              />
              {/*
                The two stamps spelled out, not only behind the hovers above: this is the panel
                someone reads when filing "it does X on my machine", and a sha you cannot select
                and paste is no use there. It is also the keyboard/screen-reader path to the same
                facts, which a hover on its own is not.
              */}
              <DataRow label="Daemon build" value={status === undefined ? UNKNOWN : buildSummary(status.build)} />
              <DataRow label="Desktop app build" value={info === undefined ? UNKNOWN : buildSummary(info.build)} />
            </dl>

            <div className="border-line space-y-2 border-t pt-3">
              <FieldRow
                label="Automatically check for updates"
                htmlFor="auto-check-updates"
                description="Looks for a new version at start and every few hours."
                control={
                  <Switch
                    id="auto-check-updates"
                    checked={autoCheckUpdates}
                    onCheckedChange={(next) => void toggleAutoCheckUpdates(next)}
                  />
                }
              />
              {updateState?.installCapability === 'auto' ? (
                <FieldRow
                  label="Install updates automatically"
                  htmlFor="auto-install-updates"
                  description="Downloads a new version by itself and installs it at a quiet moment — nothing syncing or backing up on this computer, and you are not using this window. The app restarts for a moment and carries on. Off means you click “Restart to update” yourself."
                  control={
                    <Switch
                      id="auto-install-updates"
                      checked={autoInstallUpdates}
                      onCheckedChange={(next) => void toggleAutoInstallUpdates(next)}
                    />
                  }
                />
              ) : null}
              <div className="flex items-center gap-2">
                <span className="text-ink-2 selectable text-xs">{updateStatusLabel}</span>
                {updateActionable ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    className="ml-auto shrink-0"
                    disabled={installingUpdate}
                    onClick={() => void handleUpdateInstall()}
                  >
                    {installingUpdate ? <Loader2 className="size-3 animate-spin" /> : <Download className="size-3" />}
                    {updateState?.installCapability === 'auto' ? 'Restart to update' : 'Download'}
                  </Button>
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="ml-auto shrink-0"
                    disabled={updateState?.status === 'checking'}
                    onClick={() => void api.update.checkNow()}
                  >
                    <RotateCw className="size-3" /> Check now
                  </Button>
                )}
              </div>
            </div>

            <div className="border-line flex items-center gap-2 border-t pt-3">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void api.app.openExternal('https://tailscale.com/kb/1018/acls')}
              >
                <ExternalLink className="size-3" /> Tailnet access policy
              </Button>
              <Button
                size="xs"
                variant="ghost"
                className="text-state-error ml-auto"
                onClick={() => {
                  void (async () => {
                    const res = await api.logout();
                    if (!res.ok) toast.error(errorLine(res.error));
                    else toast.success('Signed out of Scramble.');
                    await refresh();
                  })();
                }}
              >
                <LogOut className="size-3" /> Sign out
              </Button>
            </div>
          </Panel>
        </section>
      </div>
    </>
  );
}

/**
 * One editable daemon-side binary path.
 *
 * A plain `Input`, not a folder picker: the picker browses THIS machine, and the daemon may be
 * another one entirely — offering it here would let a user pick a path that cannot exist over there.
 */
function ToolPathRow({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  hint: string;
}): React.JSX.Element {
  const id = `tool-${label.replace(/\s+/g, '-')}`;
  return (
    <FieldRow
      label={label}
      htmlFor={id}
      description={hint}
      control={
        <Input
          id={id}
          value={value}
          spellCheck={false}
          placeholder="resolved from PATH"
          onChange={(e) => onChange(e.target.value)}
          className="numeric w-64"
        />
      }
    />
  );
}
