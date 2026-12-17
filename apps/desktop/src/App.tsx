import { useEffect, useRef } from 'react';
import { ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { Toaster } from '@/components/ui/sonner';
import { MeteredDecisionHost } from '@/components/backup/MeteredDecisionHost';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Rail } from '@/components/shell/Rail';
import { Titlebar } from '@/components/shell/Titlebar';
import { ActivityScreen } from '@/screens/ActivityScreen';
import { ConflictsScreen } from '@/screens/ConflictsScreen';
import { ConnectScreen, StartingScreen, SwitchingScreen } from '@/screens/ConnectScreen';
import { DashboardScreen } from '@/screens/DashboardScreen';
import { DirectScreen } from '@/screens/DirectScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { LoginScreen } from '@/screens/LoginScreen';
import { SettingsScreen } from '@/screens/SettingsScreen';
import type { UpdateStatus } from '../electron/bridge-api';
import { api, hasBridge } from '@/lib/api';
import { applyTheme, watchSystemTheme } from '@/lib/theme';
import { useAppStore } from '@/store/useAppStore';
import { AppBackground } from '@/ui-kit';

/**
 * The shell, and the state machine that decides which screen you are looking at.
 *
 * The order below is the order the states actually gate each other, and each one gets a real
 * screen rather than a spinner: no preload bridge → no daemon → daemon still starting → no Scramble
 * session → the app proper. Settings stays reachable in the last two, because "the connection is
 * wrong" is exactly the case where you need Settings.
 */
export default function App(): React.JSX.Element {
  const route = useAppStore((s) => s.route);
  const connection = useAppStore((s) => s.connection);
  const status = useAppStore((s) => s.status);
  const statusError = useAppStore((s) => s.statusError);
  const bootstrapped = useAppStore((s) => s.bootstrapped);
  const theme = useAppStore((s) => s.theme);
  const attach = useAppStore((s) => s.attach);
  const refresh = useAppStore((s) => s.refresh);
  const updateState = useAppStore((s) => s.updateState);

  useEffect(() => {
    const detach = attach();
    void refresh();
    return detach;
  }, [attach, refresh]);

  // App-wide notification for the two moments worth interrupting whatever screen is open. Every
  // other status (checking, up to date, a routine offline check failure) stays silent and only shows
  // up in Settings — an update mechanism that talks constantly is one people learn to ignore.
  // `prevStatus` is what keeps this from re-toasting on unrelated re-renders.
  const prevUpdateStatus = useRef<UpdateStatus | undefined>(undefined);
  useEffect(() => {
    const prev = prevUpdateStatus.current;
    prevUpdateStatus.current = updateState?.status;
    if (updateState === undefined || prev === updateState.status) return;
    const version = updateState.version !== undefined ? `v${updateState.version}` : 'A new version';
    const unattended = updateState.installCapability === 'auto' && updateState.autoInstall;
    if (updateState.status === 'available') {
      // With automatic installs on, the updater is already fetching it — "see Settings" would send
      // the user to a screen with nothing for them to do.
      if (unattended) return;
      toast.info(
        updateState.installCapability === 'auto'
          ? `${version} is available — see Settings to install.`
          : `${version} is available — see Settings to download.`,
      );
    } else if (updateState.status === 'downloaded') {
      toast.success(
        unattended
          ? `${version} is downloaded and will install by itself when nothing is running.`
          : `${version} is ready to install.`,
        { action: { label: 'Restart now', onClick: () => void api.update.install() } },
      );
    }
  }, [updateState]);

  // Theme: applied on mount, and re-applied when the OS flips while the preference is "system".
  useEffect(() => {
    applyTheme(theme);
    if (theme !== 'system') return undefined;
    return watchSystemTheme(() => applyTheme('system'));
  }, [theme]);

  // ── 0 · no preload bridge: the window is not the app ──────────────────────
  // Still gets a titlebar: the window is `frame: false`, so without one this state would have no
  // close button at all.
  if (!hasBridge()) {
    return (
      <div className="flex h-full flex-col">
        <Titlebar />
        <div className="grid flex-1 place-items-center p-8 text-center">
          <div className="max-w-sm space-y-2">
            <ShieldAlert className="text-state-error mx-auto size-7" />
            <h1 className="text-ink text-md font-semibold">No preload bridge</h1>
            <p className="text-ink-3 text-xs leading-relaxed">
              This page was loaded without LowScramble's preload script, so it has no way to reach a
              daemon and nothing on it would work. Start the app through Electron rather than opening
              the bundle in a browser.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const connected = connection?.state === 'connected';
  // Deliberately NOT `status?.loggedIn` — that field is `scramble-cli status`'s own answer, which
  // only checks whether a session FILE exists locally, not whether it still works. A session the
  // server has invalidated (`SessionKeyNotValid`, observed live 2026-09-25) leaves that file in
  // place, so `loggedIn` stays `true` while every real call fails — the daemon's own `#health()`
  // already folds in the bridge's verified `logged-out` condition on top of it, so `health` is the
  // one field that is actually wrong the moment a login stops working, not just when it never
  // existed. Using the raw flag here left the login screen unreachable: the gate below never
  // tripped, so the user saw every screen quietly failing instead of the one screen that fixes it.
  const loggedIn = status !== undefined && status.health !== 'logged-out';

  // ── 1 · a switch (or reconnect) is in flight ──────────────────────────────
  // Both halves of this are TRANSIENTS, and both used to fall through to `ConnectScreen` below —
  // which is why every device switch flashed the initial-setup screen: first the connection drops
  // to `connecting`, then it lands `connected` while `status` is still undefined for one more
  // round-trip, which renders as "No status … Try again" over something that is not failing.
  // `statusError` is the escape hatch: a status fetch that genuinely FAILED is a real problem and
  // belongs on `ConnectScreen`, so only the not-yet-arrived case is treated as in-flight here.
  const switching =
    connection?.state === 'connecting' ||
    (connected && bootstrapped && status === undefined && statusError === undefined);
  if (switching) {
    return (
      <Frame withRail={bootstrapped}>
        <SwitchingScreen target={connection?.info.host ?? 'this device'} />
      </Frame>
    );
  }

  // `home` stays reachable in steps 2 and 3: it asks every device for its own status and never uses
  // the daemon this window happens to be driving. Showing the connect/starting screen instead would
  // hide the whole fleet exactly when it is most useful — "my usual device is down, how are the
  // others?" — and the rail keeps Settings and the device switcher within reach.
  const homeStaysUp = route === 'home';

  // ── 2 · no daemon behind the window ───────────────────────────────────────
  if (!connected || (bootstrapped && status === undefined)) {
    if (homeStaysUp) {
      return (
        <Frame withRail={bootstrapped}>
          <HomeScreen />
        </Frame>
      );
    }
    return (
      <Frame>
        <ConnectScreen />
      </Frame>
    );
  }

  // ── 3 · daemon present but still coming up ────────────────────────────────
  if (status?.health === 'starting') {
    if (homeStaysUp) {
      return (
        <Frame withRail>
          <HomeScreen />
        </Frame>
      );
    }
    return (
      <Frame>
        <StartingScreen />
      </Frame>
    );
  }

  // ── 4 · no Scramble session — but Settings still has to be reachable ──────
  // `direct` is exempt for the same reason Settings is, and a stronger one: a folder synced to the
  // user's own SSH-reachable machine never touches Scramble Cloud, so a missing Scramble session is
  // not a reason it cannot run. Gating it here would make the app refuse to do work it is perfectly
  // able to do, and hide the screen that says so. The machine backups that also live on that screen
  // DO need a session — but they say so themselves, per machine, rather than taking the SSH half
  // of the screen down with them.
  // `home` is exempt for a different reason: it fetches OTHER devices' status independently of
  // this device's own session, so a login problem here says nothing about whether homeserver (say) is
  // fine — hiding the one screen that would show that would be exactly backwards. (It is also where
  // the app opens, so gating it would turn a signed-out device into a login wall before anything
  // else could be seen.)
  if (!loggedIn && route !== 'settings' && route !== 'direct' && route !== 'home') {
    return (
      <Frame withRail>
        <LoginScreen />
      </Frame>
    );
  }

  // ── 5 · the app ───────────────────────────────────────────────────────────
  return (
    <Frame withRail>
      {route === 'home' ? <HomeScreen /> : null}
      {route === 'dashboard' ? <DashboardScreen /> : null}
      {route === 'direct' ? <DirectScreen /> : null}
      {route === 'conflicts' ? <ConflictsScreen /> : null}
      {route === 'activity' ? <ActivityScreen /> : null}
      {route === 'settings' ? <SettingsScreen /> : null}
    </Frame>
  );
}

function Frame({
  children,
  withRail = false,
}: {
  children: React.ReactNode;
  withRail?: boolean;
}): React.JSX.Element {
  return (
    <TooltipProvider delayDuration={350}>
      <AppBackground />
      <div className="flex h-full flex-col">
        <Titlebar />
        <div className="flex min-h-0 flex-1">
          {withRail ? <Rail /> : null}
          <main className="min-w-0 flex-1 overflow-y-auto">{children}</main>
        </div>
      </div>
      <MeteredDecisionHost />
      <Toaster position="bottom-right" />
    </TooltipProvider>
  );
}
