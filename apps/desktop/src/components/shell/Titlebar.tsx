import { useEffect, useState } from 'react';
import { Copy, Lock, Minus, Square, X } from 'lucide-react';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';

/**
 * The whole titlebar: the window is `frame: false` (main.ts), so this replaces the OS chrome
 * entirely rather than sitting under it. Minimize/maximize/close all cross the IPC bridge — there
 * is no native button left to do it (see bridge-api.ts's `window.*`).
 *
 * The bar itself is a drag region (`-webkit-app-region: drag`); every clickable child opts back
 * out (`-webkit-app-region: no-drag`) or clicks would just move the window instead of firing.
 */
export function Titlebar(): React.JSX.Element {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    void api.window.isMaximized().then(setMaximized);
    return api.onWindowMaximized(setMaximized);
  }, []);

  return (
    <div
      className="glass-bar border-line relative z-20 flex h-9 shrink-0 items-center gap-2 border-b pl-3"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      onDoubleClick={() => void api.window.toggleMaximize()}
    >
      <Lock className="text-signal size-3.5 shrink-0" aria-hidden="true" />
      <span className="text-ink-2 text-2xs font-medium">LowScramble</span>

      <div
        className="ml-auto flex h-full shrink-0 items-stretch"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <TitlebarButton label="Minimize" onClick={() => void api.window.minimize()}>
          <Minus className="size-3.5" />
        </TitlebarButton>
        <TitlebarButton label={maximized ? 'Restore' : 'Maximize'} onClick={() => void api.window.toggleMaximize()}>
          {maximized ? <Copy className="size-3" /> : <Square className="size-3" />}
        </TitlebarButton>
        <TitlebarButton label="Close" danger onClick={() => void api.window.close()}>
          <X className="size-3.5" />
        </TitlebarButton>
      </div>
    </div>
  );
}

function TitlebarButton({
  label,
  danger = false,
  onClick,
  children,
}: {
  label: string;
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'text-ink-3 inline-flex w-11 items-center justify-center transition-colors',
        danger ? 'hover:bg-state-error hover:text-white' : 'hover:bg-surface-3 hover:text-ink',
      )}
    >
      {children}
    </button>
  );
}
