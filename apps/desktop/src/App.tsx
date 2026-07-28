import { useEffect, useRef } from 'react';
import { ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Rail } from '@/components/shell/Rail';
import { Titlebar } from '@/components/shell/Titlebar';
import { ActivityScreen } from '@/screens/ActivityScreen';
import { ConflictsScreen } from '@/screens/ConflictsScreen';
import { ConnectScreen, StartingScreen } from '@/screens/ConnectScreen';
import { DashboardScreen } from '@/screens/DashboardScreen';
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

  // App-wide notifications for the two moments worth interrupting whatever screen is open —
  // everything else (checking, up to date, a routine offline check failure) stays silent and only
  // shows up in Settings. `prevStatus` guards against re-toasting on every unrelated re-render.
  const prevUpdateStatus = useRef<UpdateStatus | undefined>(undefined);
  useEffect(() => {
    const prev = prevUpdateStatus.current;
    prevUpdateStatus.current = updateState?.status;
    if (updateState === undefined || prev === updateState.status) return;
    const version = updateState.version !== undefined ? `v${updateState.version}` : 'a new version';
    if (updateState.status === 'available') {
      toast.info(
        updateState.installCapability === 'auto'
          ? `${version} is available — see Settings to install.`
          : `${version} is available — see Settings to download.`,
      );
    } else if (updateState.status === 'downloaded') {
      toast.success(`${version} is ready to install.`, {
        action: { label: 'Restart now', onClick: () => void api.update.install() },
      });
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
  const loggedIn = status?.loggedIn === true;

  // ── 1 · no daemon behind the window ───────────────────────────────────────
  if (!connected || (bootstrapped && status === undefined)) {
    return (
      <Frame>
        <ConnectScreen />
      </Frame>
    );
  }

  // ── 2 · daemon present but still coming up ────────────────────────────────
  if (status?.health === 'starting') {
    return (
      <Frame>
        <StartingScreen />
      </Frame>
    );
  }

  // ── 3 · no Scramble session — but Settings still has to be reachable ──────
  if (!loggedIn && route !== 'settings') {
    return (
      <Frame withRail>
        <LoginScreen />
      </Frame>
    );
  }

  // ── 4 · the app ───────────────────────────────────────────────────────────
  return (
    <Frame withRail>
      {route === 'dashboard' ? <DashboardScreen /> : null}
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
      <Toaster position="bottom-right" />
    </TooltipProvider>
  );
}
