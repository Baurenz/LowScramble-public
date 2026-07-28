import { useState } from 'react';
import { Laptop, Loader2, Network } from 'lucide-react';
import { toast } from 'sonner';
import { Led } from '@/components/primitives/Led';
import { SecretField, TextField } from '@/components/primitives/Field';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';
import { Button } from '@/ui-kit';

/**
 * Which daemon this window drives.
 *
 * The bearer token is write-only from here: it travels inward once, the main process puts it in
 * the OS keychain, and nothing can read it back into this process — which is why a stored token
 * shows as a placeholder rather than a masked value. ADR-0007 makes it mandatory on TCP, and the
 * form says so instead of letting the connection fail later with a vaguer error.
 */
export function ConnectionForm({ compact = false }: { compact?: boolean }): React.JSX.Element {
  const connection = useAppStore((s) => s.connection);
  const reconnect = useAppStore((s) => s.reconnect);

  const [mode, setMode] = useState<'local' | 'tailscale'>(connection?.info.mode ?? 'local');
  const [host, setHost] = useState(connection?.info.host ?? '');
  const [port, setPort] = useState(String(connection?.info.port ?? 47433));
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);

  const hasStoredToken = connection?.info.hasToken === true;
  const keychainMissing = connection?.info.keychainAvailable === false;
  const parsedPort = Number.parseInt(port, 10);
  const portValid = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535;
  const tailnetHost = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host.trim());

  const canApply =
    mode === 'local' || (host.trim() !== '' && portValid && (hasStoredToken || token !== ''));

  const apply = async (): Promise<void> => {
    setBusy(true);
    try {
      const next = await api.connection.set(
        mode === 'local'
          ? { mode }
          : {
              mode,
              host: host.trim(),
              port: parsedPort,
              ...(token !== '' ? { token } : {}),
            },
      );
      setToken('');
      if (next.state === 'connected') toast.success('Connected to the daemon.');
      else toast.error(next.lastError ?? 'The daemon did not answer.');
      await reconnect();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not apply the connection settings.');
    } finally {
      setBusy(false);
    }
  };

  const test = async (): Promise<void> => {
    // Probe what is actually on screen, not the last SAVED connection — nothing here is
    // persisted, so the entered token is safe to send even before "Connect" is clicked.
    setBusy(true);
    try {
      const next = await api.connection.test(
        mode === 'local'
          ? { mode }
          : {
              mode,
              host: host.trim(),
              port: parsedPort,
              ...(token !== '' ? { token } : {}),
            },
      );
      if (next.state === 'connected') toast.success('The daemon answered.');
      else toast.error(next.lastError ?? 'No answer from the daemon.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cn('space-y-4', compact ? '' : 'max-w-xl')}>
      {/* Mode picker: two real choices, described by what they mean operationally. */}
      <div className="grid gap-2 sm:grid-cols-2">
        <ModeCard
          active={mode === 'local'}
          onClick={() => setMode('local')}
          icon={Laptop}
          title="This device"
          body="Talks to a daemon on this machine over its Unix socket (named pipe on Windows). No port is opened and no token is needed — the OS enforces access."
        />
        <ModeCard
          active={mode === 'tailscale'}
          onClick={() => setMode('tailscale')}
          icon={Network}
          title="A tailnet device"
          body="Talks to a daemon on another Tailscale machine over TCP. Only 100.64.0.0/10 addresses are accepted, and a bearer token is required."
        />
      </div>

      {mode === 'tailscale' ? (
        <div className="space-y-3">
          <div className="grid grid-cols-[1fr_6.5rem] gap-3">
            <TextField
              label="Tailscale IPv4"
              value={host}
              onChange={setHost}
              placeholder="100.x.y.z"
              mono
              {...(host.trim() !== '' && !tailnetHost
                ? {
                    hint: (
                      <span className="text-state-warn">
                        That is not a tailnet address. The daemon refuses anything outside 100.64.0.0/10.
                      </span>
                    ),
                  }
                : {})}
            />
            <TextField
              label="Port"
              value={port}
              onChange={setPort}
              mono
              inputMode="numeric"
              {...(portValid ? {} : { hint: <span className="text-state-warn">1–65535</span> })}
            />
          </div>

          <SecretField
            label="Bearer token"
            value={token}
            onChange={setToken}
            placeholder={hasStoredToken ? 'Stored in the OS keychain — leave blank to keep it' : 'Paste the daemon’s token'}
            hint={
              keychainMissing
                ? 'This machine has no usable OS keychain, so a token cannot be saved here. Run the GUI on a desktop session, or drive this daemon from the CLI.'
                : 'Kept in the OS keychain. It is never written to a settings file, never logged, and never sent back to this window.'
            }
          />
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Button size="sm" disabled={busy || !canApply} onClick={() => void apply()}>
          {busy ? <Loader2 className="size-3 animate-spin" /> : null}
          {mode === 'local' ? 'Use the local daemon' : 'Connect'}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy || !canApply} onClick={() => void test()}>
          Test connection
        </Button>

        {connection !== undefined ? (
          <span className="text-ink-3 ml-auto flex items-center gap-1.5 text-2xs">
            <Led
              tone={
                connection.state === 'connected'
                  ? 'ok'
                  : connection.state === 'connecting'
                    ? 'sync'
                    : connection.state === 'error'
                      ? 'error'
                      : 'offline'
              }
              pulse={connection.state === 'connecting'}
              size={6}
            />
            {connection.state}
          </span>
        ) : null}
      </div>

      {connection?.lastError !== undefined && connection.state !== 'connected' ? (
        <p className="selectable text-state-error text-2xs">{connection.lastError}</p>
      ) : null}
    </div>
  );
}

function ModeCard({
  active,
  onClick,
  icon: Icon,
  title,
  body,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: string;
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'glass p-3 text-left transition-colors',
        active ? 'glass-pill border-signal/50 bg-signal-wash' : 'hover:bg-surface-2/60',
      )}
    >
      <span className="flex items-center gap-2">
        <Icon className={cn('size-3.5', active ? 'text-signal' : 'text-ink-3')} aria-hidden="true" />
        <span className="text-ink text-xs font-semibold">{title}</span>
      </span>
      <span className="text-ink-3 mt-1 block text-2xs leading-relaxed">{body}</span>
    </button>
  );
}
