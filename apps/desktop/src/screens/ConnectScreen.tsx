import { Loader2, PlugZap, ServerCog } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConnectionForm } from '@/components/connection/ConnectionForm';
import { Led } from '@/components/primitives/Led';
import { Panel } from '@/components/primitives/Panel';
import { summariseDaemon } from '@/lib/daemonState';
import { useAppStore } from '@/store/useAppStore';

/**
 * Shown whenever there is no usable daemon behind the window.
 *
 * Three genuinely different situations share this screen and each says its own thing: still
 * connecting, never configured, or configured but unreachable. None of them is a spinner with no
 * explanation — the whole app is dark without a daemon, so this screen owes the user a reason.
 */
export function ConnectScreen(): React.JSX.Element {
  const connection = useAppStore((s) => s.connection);
  const bootstrapped = useAppStore((s) => s.bootstrapped);
  const reconnect = useAppStore((s) => s.reconnect);
  const summary = summariseDaemon(connection, undefined, { activeJobs: 0, errored: 0, conflicts: 0 });

  const connecting = connection?.state === 'connecting' || !bootstrapped;

  return (
    <div className="grid min-h-full place-items-center p-8">
      <div className="w-full max-w-2xl space-y-4">
        <Panel className="p-6">
          <div className="flex items-start gap-4">
            <span className="border-line text-ink-3 mt-0.5 grid size-10 shrink-0 place-items-center rounded-lg border">
              {connecting ? <Loader2 className="size-5 animate-spin" /> : <PlugZap className="size-5" />}
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="text-ink flex items-center gap-2.5 text-xl font-semibold tracking-tight">
                <Led tone={summary.tone} pulse={summary.busy} size={9} />
                {connecting ? 'Reaching the daemon' : summary.label}
              </h1>
              <p className="text-ink-2 mt-1.5 text-sm leading-relaxed">{summary.detail}</p>

              {connection?.state === 'error' ? (
                <ul className="text-ink-3 mt-2 space-y-1 text-2xs">
                  <li>· Is the daemon running on that machine? On Linux: <span className="numeric">systemctl --user status scramblesync</span></li>
                  <li>· For a tailnet daemon, is Tailscale up on both ends, and does the bearer token match?</li>
                  <li>· A tailnet daemon only listens on <span className="numeric">100.64.0.0/10</span> — a LAN address will never answer.</li>
                </ul>
              ) : null}

              {!connecting ? (
                <Button size="sm" variant="secondary" className="mt-3" onClick={() => void reconnect()}>
                  <ServerCog className="size-3" /> Try again
                </Button>
              ) : null}
            </div>
          </div>
        </Panel>

        {/* Offered only once we have STOPPED trying. Asking "which daemon should this window
            drive?" while a connection attempt is still in flight offers a choice at the one moment
            the app is already acting on the last one — and it is the panel that made a routine
            device switch look like the app had reset itself. See SwitchingScreen. */}
        {connecting ? null : (
          <Panel className="p-5">
            <h2 className="text-ink text-xs font-semibold">Which daemon should this window drive?</h2>
            <p className="text-ink-3 mt-1 mb-4 text-2xs leading-relaxed">
              The window does no syncing itself. It drives a LowScramble daemon — on this machine, or on
              another device in your tailnet such as a home server.
            </p>
            <ConnectionForm compact />
          </Panel>
        )}
      </div>
    </div>
  );
}

/**
 * A connection attempt is in flight — a TRANSIENT, not a configuration problem.
 *
 * Deliberately **not** {@link ConnectScreen}. That screen carries the "Which daemon should this
 * window drive?" setup form, which is exactly right for someone who has no daemon and exactly wrong
 * to flash at someone who just picked a different device in the switcher. Reported 2026-08-24: every
 * device switch showed the initial-setup screen for a moment and then vanished, which reads as a
 * glitch rather than as progress — and worse, it offers a *choice* at the one moment the app is
 * already acting on the choice just made.
 *
 * Two consecutive states both used to land on `ConnectScreen` during one switch: the connection
 * dropping to `connecting`, and then landing `connected` with `status` still undefined for one more
 * round-trip (which `summariseDaemon` renders as "No status", complete with a "Try again" button for
 * a thing that was not failing).
 */
export function SwitchingScreen({ target }: { target?: string }): React.JSX.Element {
  return (
    <div className="grid min-h-full place-items-center p-8">
      <Panel className="w-full max-w-md p-6">
        <div className="flex items-start gap-3">
          <Loader2 className="text-signal mt-0.5 size-4 shrink-0 animate-spin" />
          <div>
            <h1 className="text-ink text-md font-semibold tracking-tight">
              Connecting to {target ?? 'the daemon'}
            </h1>
            <p className="text-ink-2 mt-1 text-xs leading-relaxed">
              Reading its vaults, folders and machines. Nothing needs doing here.
            </p>
          </div>
        </div>
      </Panel>
    </div>
  );
}

/** The daemon answered but is still coming up — a real state, not a generic spinner. */
export function StartingScreen(): React.JSX.Element {
  const status = useAppStore((s) => s.status);
  return (
    <div className="grid min-h-full place-items-center p-8">
      <Panel className="w-full max-w-md p-6">
        <div className="flex items-start gap-3">
          <Loader2 className="text-signal mt-0.5 size-4 shrink-0 animate-spin" />
          <div>
            <h1 className="text-ink text-md font-semibold tracking-tight">
              {status?.host ?? 'The daemon'} is starting
            </h1>
            <p className="text-ink-2 mt-1 text-xs leading-relaxed">
              It is bringing up the Scramble bridge and rclone. Vaults and folders appear as soon as that
              finishes — nothing needs doing here.
            </p>
            {status !== undefined && status.issues.length > 0 ? (
              <ul className="text-ink-3 mt-2 space-y-1 text-2xs">
                {status.issues.map((issue) => (
                  <li key={issue} className="selectable">
                    {issue}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      </Panel>
    </div>
  );
}
