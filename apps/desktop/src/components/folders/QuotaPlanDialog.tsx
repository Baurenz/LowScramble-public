import { useState } from 'react';
import type { FolderPairStatus, PairHold, QuotaChoice, VaultStatus } from '@lowscramble/ipc';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { errorLine } from '@/lib/errors';
import { basename, formatQuotaBytes, formatWhen } from '@/lib/format';
import { useAppStore } from '@/store/useAppStore';

/**
 * "This folder will not fit in today's upload allowance — what should happen?"
 *
 * The dialog **presents**; it never decides. Every button here comes from `hold.choices`, which the
 * daemon computed for this pair and re-checks before acting — so the app cannot offer something the
 * daemon would refuse, and the two cannot drift apart as either side changes.
 *
 * It is also not the mechanism. The daemon cannot push a modal, and a refusal usually arrives from
 * a scheduled run while nobody is looking; the durable signal is `FolderPairStatus.hold`, rendered
 * on the row and in the dashboard notice. This dialog is one way in.
 */

export interface QuotaTarget {
  vault: VaultStatus;
  pair: FolderPairStatus;
}

/** Narrow a hold to the only kind this dialog can answer. */
function decisionOf(hold: PairHold | undefined): Extract<PairHold, { kind: 'needs-decision' }> | undefined {
  return hold?.kind === 'needs-decision' ? hold : undefined;
}

function DataRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <span className="text-ink-3 text-2xs">{label}</span>
      <span className="text-ink-1 font-mono text-xs tabular-nums">{value}</span>
    </div>
  );
}

export function QuotaPlanDialog({
  target,
  onOpenChange,
  onExclude,
}: {
  target: QuotaTarget | undefined;
  onOpenChange: (open: boolean) => void;
  onExclude: (target: QuotaTarget) => void;
}): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const [busy, setBusy] = useState(false);

  const hold = decisionOf(target?.pair.hold);
  const plan = hold?.plan;
  const choices = hold?.choices ?? [];
  const backup = target?.pair.mode === 'backup';

  const decide = async (choice: QuotaChoice, said: string): Promise<void> => {
    if (target === undefined) return;
    setBusy(true);
    try {
      const res = await api.syncDecide(target.vault.id, target.pair.pairId, choice);
      if (!res.ok) {
        toast.error(errorLine(res.error));
        return;
      }
      toast.success(said);
      onOpenChange(false);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={target !== undefined && hold !== undefined} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {plan?.daysNeeded !== undefined
              ? `This folder needs about ${String(plan.daysNeeded)} ${plan.daysNeeded === 1 ? 'day' : 'days'} of upload allowance`
              : 'This folder does not fit in what is left of today’s upload allowance'}
          </DialogTitle>
          <DialogDescription>
            LowScramble stopped this run before it started, so nothing was uploaded and nothing on
            either side was changed.
          </DialogDescription>
        </DialogHeader>

        <div className="border-line bg-surface-2 rounded-sm border px-3 py-2">
          <div className="text-ink-2 mb-1 text-2xs">{target && basename(target.pair.localPath)}</div>
          {plan !== undefined && (
            <>
              <DataRow
                // An `estimate` is an upper bound, not a measurement. Saying "would upload" about a
                // bound would be presenting a guess as a fact.
                label={plan.confidence === 'estimate' ? 'Would upload at most' : 'Would upload'}
                value={`${formatQuotaBytes(plan.bytes)} · ${plan.files.toLocaleString()} files`}
              />
              <DataRow
                label="Left in today’s plan"
                value={`${formatQuotaBytes(plan.remainingBytes)} of ${formatQuotaBytes(plan.budgetBytes)}`}
              />
            </>
          )}
        </div>

        {plan?.confidence === 'estimate' && (
          <p className="text-ink-3 text-2xs">This is an upper bound, not a measurement.</p>
        )}

        {/* Case A — waiting is genuinely enough. */}
        {plan?.retryAt !== undefined && (
          <p className="text-ink-2 text-xs">
            <span className="text-ink-1 font-medium">Waiting would be enough.</span> Older uploads
            drop out of the rolling 24-hour window at{' '}
            <span className="font-mono">{formatWhen(plan.retryAt)}</span>. From then there is room
            for all of it.
          </p>
        )}

        {/* Case B, backup — no amount of waiting is enough in one day, but a one-way folder CAN
            arrive in slices, so this offers the real thing rather than homework. */}
        {plan?.daysNeeded !== undefined && backup && (
          <div className="text-ink-2 space-y-2 text-xs">
            <p>
              No amount of waiting fits this into one day’s allowance. Nothing has run, and nothing
              will until you choose.
            </p>
            <p>
              <span className="text-ink-1 font-medium">
                LowScramble can send it a day at a time.
              </span>{' '}
              Each run stops at the day’s allowance and picks up where it left off. Nothing is
              deleted anywhere while it is part-way through — a backup folder only ever adds.
            </p>
            {/* The days figure is a projection and is labelled as one. A soft cutoff finishes the
                file it is mid-way through, so a day can run slightly over; and the folder can grow
                between runs. Both are re-measured before every slice. */}
            <p className="text-ink-3">
              About {String(plan.daysNeeded)} {plan.daysNeeded === 1 ? 'day' : 'days'} at today’s
              settings — a projection, not a promise. It is re-checked before every run.
            </p>
          </div>
        )}

        {/* Case B, two-way — the same size problem, but a fundamentally different constraint: a
            part-finished baseline would read the files that never arrived as deletions. */}
        {plan?.daysNeeded !== undefined && !backup && (
          <div className="text-ink-2 space-y-2 text-xs">
            <p>
              Two-way sync works from a baseline that records what both sides held at one moment. A
              baseline built from a half-arrived folder would record the files that never made it as
              deleted, and the next ordinary run would delete them for real. So LowScramble will not
              send a two-way folder in daily parts.
            </p>
            <p className="text-ink-1 font-medium">What works today</p>
            <p>
              <span className="text-ink-1">Exclude part of it.</span> Leave out the largest
              subfolder, let the rest finish, then drop the exclusion and sync the remainder. Each
              step has to fit inside one day’s allowance.
            </p>
          </div>
        )}

        <p className="text-ink-3 text-2xs">
          Counted from what this device uploaded in the last 24 hours — a rolling window, not since
          midnight. Another device, or Scramble’s own apps, can use the same account allowance
          without this daemon seeing it, so the real remaining amount may be lower.
        </p>

        <DialogFooter className="gap-2">
          {choices.includes('wait') && plan?.retryAt !== undefined && (
            <Button disabled={busy} onClick={() => void decide('wait', `Starts on its own at ${formatWhen(plan.retryAt)}.`)}>
              {busy && <Loader2 className="mr-1 size-3 animate-spin" />}
              Start it at {formatWhen(plan.retryAt)}
            </Button>
          )}
          {/* The primary answer for a folder that needs several days. Rendered only when the daemon
              offered it, which it does not do for a two-way pair or with no allowance left today. */}
          {choices.includes('daily') && (
            <Button
              disabled={busy}
              onClick={() =>
                void decide(
                  'daily',
                  plan?.daysNeeded !== undefined
                    ? `Sending a slice each day — about ${String(plan.daysNeeded)} to go.`
                    : 'Sending a slice each day until it is done.',
                )
              }
            >
              {busy && <Loader2 className="mr-1 size-3 animate-spin" />}
              {plan?.daysNeeded !== undefined
                ? `Send it over about ${String(plan.daysNeeded)} days`
                : 'Send it a day at a time'}
            </Button>
          )}
          {choices.includes('today-only') && (
            <Button
              variant="outline"
              disabled={busy}
              title="One run, capped at what is left of today's allowance. It asks again afterwards."
              onClick={() => void decide('today-only', 'Sending as much as today’s allowance permits.')}
            >
              Just today’s worth
            </Button>
          )}
          {/* Not a `choices` entry: excluding is an ordinary folder edit, not a quota decision — and
              the daemon clears the hold when the excludes change. */}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              if (target === undefined) return;
              onOpenChange(false);
              onExclude(target);
            }}
          >
            Exclude part of it
          </Button>
          {choices.includes('dismiss') && (
            <Button
              variant="ghost"
              disabled={busy}
              title="Nothing runs. This folder stays held until you choose."
              onClick={() => void decide('dismiss', 'Held. This folder will not sync until you choose.')}
            >
              Not now
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
