import { useEffect } from 'react';
import { MeteredDecisionDialog } from '@/components/backup/MeteredDecisionDialog';
import { pendingMeteredDecision } from '@/lib/meteredGate';
import { useAppStore } from '@/store/useAppStore';
import { useMeteredDialog } from '@/store/useMeteredDialog';

/**
 * Mounted once, in the app frame. Opens the metered-connection question by itself the first time
 * the daemon reports that no unlimited connection has been seen for two days — once per metered
 * stretch per window; the daemon's own snooze does the rest. A person who closes it with "Decide
 * later" can still open it from the machine's hold note.
 */
export function MeteredDecisionHost(): React.JSX.Element {
  const machines = useAppStore((s) => s.status?.machineBackups);
  const show = useMeteredDialog((s) => s.show);
  const open = useMeteredDialog((s) => s.open);
  const dismissedFor = useMeteredDialog((s) => s.dismissedFor);
  const pending = pendingMeteredDecision(machines);

  useEffect(() => {
    if (pending === undefined || open || dismissedFor === pending.since) return;
    show();
  }, [pending, open, dismissedFor, show]);

  return <MeteredDecisionDialog />;
}
