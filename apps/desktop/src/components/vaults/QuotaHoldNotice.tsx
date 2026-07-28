import type { FolderPairStatus, VaultStatus } from '@lowscramble/ipc';
import { Hourglass } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { formatQuotaBytes } from '@/lib/format';
import { PathText } from '@/components/primitives/PathText';

/**
 * "Some folders are waiting on an upload-allowance decision."
 *
 * This — not the dialog — is the mechanism. The daemon cannot push a modal, and a refusal usually
 * arrives from a scheduled run while nobody is at the screen; so the durable path is a fact on the
 * dashboard that is still here tomorrow, whether or not the window was open when it happened.
 *
 * Renders only *un-acknowledged* holds. A user who chose "not now" said stop asking, and a notice
 * that keeps asking is the same nag in a different shape.
 */
export function QuotaHoldNotice({
  vaults,
  onReview,
}: {
  vaults: VaultStatus[];
  onReview: (vault: VaultStatus, pair: FolderPairStatus) => void;
}): React.JSX.Element | null {
  const held: { vault: VaultStatus; pair: FolderPairStatus; bytes: number | undefined }[] = [];
  for (const vault of vaults) {
    for (const pair of vault.folders) {
      const hold = pair.hold;
      if (hold?.kind !== 'needs-decision' || hold.acknowledgedAt !== undefined) continue;
      held.push({ vault, pair, bytes: hold.plan?.bytes });
    }
  }
  if (held.length === 0) return null;

  const one = held.length === 1;
  return (
    <section className="border-state-warn/35 bg-state-warn/5 space-y-2 rounded-sm border px-4 py-3">
      <div className="flex items-center gap-2">
        <Hourglass className="text-state-warn size-3.5 shrink-0" />
        <h2 className="text-ink-1 text-xs font-medium">
          {one
            ? 'One folder is waiting on an upload-allowance decision'
            : `${String(held.length)} folders are waiting on an upload-allowance decision`}
        </h2>
      </div>
      {/* Says what did NOT happen, first. The single most reassuring fact about a declined run is
          that it declined *before* touching anything. */}
      <p className="text-ink-2 text-2xs">
        A run was stopped before it started because it would use more of the daily upload allowance
        than LowScramble is allowed to plan for. Nothing was uploaded, and nothing on either side was
        changed.
      </p>
      <ul className="space-y-1">
        {held.map(({ vault, pair, bytes }) => (
          <li key={`${vault.id}:${pair.pairId}`} className="flex items-center gap-3">
            <PathText path={pair.localPath} max={38} className="text-ink-2 min-w-0 flex-1 text-2xs" />
            {bytes !== undefined && (
              <span className="numeric text-ink-3 shrink-0 text-2xs">
                would upload {formatQuotaBytes(bytes)}
              </span>
            )}
            <Button size="xs" variant="outline" onClick={() => onReview(vault, pair)}>
              Review
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
