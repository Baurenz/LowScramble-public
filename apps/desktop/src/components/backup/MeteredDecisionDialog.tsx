import { useEffect, useState } from 'react';
import type { NetworkGateInfo } from '@lowscramble/ipc';
import { Loader2, SignalHigh } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { api } from '@/lib/api';
import { errorLine } from '@/lib/errors';
import {
  CAP_CHOICES,
  DEFAULT_CAP_ID,
  capBytesFor,
  describeGap,
  meteredHoldOf,
} from '@/lib/meteredGate';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';
import { useMeteredDialog } from '@/store/useMeteredDialog';

type Choice = 'allow' | 'wait' | 'trust-network';

/**
 * "This computer has had no unlimited connection for two days. How should it back up?"
 *
 * Machine backups do not upload over a metered connection (a phone hotspot, a link Windows marks
 * metered). Waiting is the right default for an evening, and the wrong one for a week — a restore
 * point that is days old is a risk the person should weigh against their data plan, not have made
 * for them. So after 48 h the daemon asks, and this is the question.
 *
 * Three answers, picked and then confirmed (a mis-tap here costs data volume, so no row is a
 * one-click action):
 *  - back up anyway — for 12 h, optionally capped, then it goes back to waiting;
 *  - keep waiting — the question returns in 24 h;
 *  - this network is fine — remembered by name, for a hotspot with an unlimited plan.
 *
 * Nothing already uploaded is touched by any of them.
 */
export function MeteredDecisionDialog(): React.JSX.Element {
  const open = useMeteredDialog((s) => s.open);
  const close = useMeteredDialog((s) => s.close);
  const machines = useAppStore((s) => s.status?.machineBackups);
  const refresh = useAppStore((s) => s.refresh);
  const hold = meteredHoldOf(machines);

  const [info, setInfo] = useState<NetworkGateInfo | undefined>(undefined);
  const [choice, setChoice] = useState<Choice | undefined>(undefined);
  const [capId, setCapId] = useState(DEFAULT_CAP_ID);
  const [busy, setBusy] = useState(false);

  // A fresh reading each time it opens: the network may have changed since the hold was written,
  // and "trust this network" must name the one the person is on NOW.
  useEffect(() => {
    if (!open) return;
    setChoice(undefined);
    setCapId(DEFAULT_CAP_ID);
    let live = true;
    void api.networkStatus().then((res) => {
      if (live && res.ok && res.data !== undefined) setInfo(res.data.network);
    });
    return () => {
      live = false;
    };
  }, [open]);

  const network = info?.cost.network ?? hold?.network;
  const gap = describeGap(hold?.lastUnmeteredAt ?? hold?.since, Date.now());
  const canTrust = network !== undefined && network.trim() !== '';

  const apply = async (): Promise<void> => {
    if (choice === undefined) return;
    setBusy(true);
    try {
      const res = await api.networkDecide(
        choice,
        choice === 'allow' ? capBytesFor(capId) : undefined,
        // The name on the screen: the daemon refuses the answer if the machine roamed since.
        choice === 'trust-network' ? network : undefined,
      );
      if (!res.ok) {
        toast.error(errorLine(res.error));
        return;
      }
      toast.success(
        choice === 'allow'
          ? 'Backing up over this connection for the next 12 hours.'
          : choice === 'wait'
            ? 'Waiting for an unlimited connection. You will be asked again tomorrow.'
            : `“${network ?? 'This network'}” is now treated as unlimited.`,
      );
      close(hold?.since);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close(hold?.since))}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {gap !== undefined
              ? `No unlimited connection for ${gap}`
              : 'This computer is on a metered connection'}
          </DialogTitle>
          <DialogDescription>
            Backups wait for an unlimited connection so they never eat a data plan unasked.
            {network !== undefined ? ` Right now you are on “${network}”.` : ''} Nothing already
            uploaded is affected, whichever you pick.
          </DialogDescription>
        </DialogHeader>

        <div role="radiogroup" aria-label="How should backups go?" className="space-y-2">
          <ChoiceRow
            checked={choice === 'allow'}
            onSelect={() => setChoice('allow')}
            title="Back up now over this connection"
            body="For the next 12 hours, then it goes back to waiting."
          >
            {choice === 'allow' ? (
              <Select value={capId} onValueChange={setCapId}>
                <SelectTrigger className="mt-2 h-11 w-full" aria-label="How much may it upload?">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CAP_CHOICES.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
          </ChoiceRow>
          <ChoiceRow
            checked={choice === 'wait'}
            onSelect={() => setChoice('wait')}
            title="Keep waiting"
            body="Uploads resume by themselves on an unlimited connection. You are asked again in 24 hours."
          />
          <ChoiceRow
            checked={choice === 'trust-network'}
            onSelect={() => (canTrust ? setChoice('trust-network') : undefined)}
            disabled={!canTrust}
            title={canTrust ? `“${network}” is unlimited` : 'This network is unlimited'}
            body={
              canTrust
                ? 'For a hotspot with an unlimited plan. Remembered by its name.'
                : 'This connection has no name LowScramble can remember.'
            }
          />
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" className="min-h-11" onClick={() => close(hold?.since)} disabled={busy}>
            Decide later
          </Button>
          <Button className="min-h-11" onClick={() => void apply()} disabled={choice === undefined || busy}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            Apply
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ChoiceRow({
  checked,
  onSelect,
  title,
  body,
  disabled = false,
  children,
}: {
  checked: boolean;
  onSelect: () => void;
  title: string;
  body: string;
  disabled?: boolean;
  children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <div
      className={cn(
        'border-line rounded-md border px-4 py-3 transition-colors',
        checked ? 'border-accent bg-surface-2' : 'hover:bg-surface-2/45',
        disabled ? 'opacity-50' : '',
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={checked}
        disabled={disabled}
        onClick={onSelect}
        className="flex min-h-11 w-full items-start gap-3 text-left"
      >
        <SignalHigh className="text-ink-3 mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="text-ink-1 block text-xs font-medium">{title}</span>
          <span className="text-ink-3 block text-2xs leading-relaxed">{body}</span>
        </span>
      </button>
      {children}
    </div>
  );
}
