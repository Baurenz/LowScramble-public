import { useEffect, useState } from 'react';
import type { FolderPairStatus, VaultStatus } from '@lowscramble/ipc';
import { FolderPlus, PlayCircle, Vault as VaultIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/primitives/Chip';
import { EmptyState } from '@/components/primitives/EmptyState';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { Led } from '@/components/primitives/Led';
import { Panel, SectionLabel } from '@/components/primitives/Panel';
import { Readout, ReadoutStrip } from '@/components/primitives/Readout';
import { TopBar } from '@/components/shell/TopBar';
import { AddFolderDialog } from '@/components/folders/AddFolderDialog';
import { EditFolderDialog, RemoveFolderDialog, type FolderTarget } from '@/components/folders/FolderDialogs';
import { QuotaPlanDialog, type QuotaTarget } from '@/components/folders/QuotaPlanDialog';
import { DeleteVaultDialog, UnlockVaultDialog, VaultSettingsDialog } from '@/components/vaults/VaultDialogs';
import { VaultPanel } from '@/components/vaults/VaultPanel';
import { QuotaHoldNotice } from '@/components/vaults/QuotaHoldNotice';
import { api } from '@/lib/api';
import { bridgeLabel, bridgeTone, summariseDaemon } from '@/lib/daemonState';
import { errorLine } from '@/lib/errors';
import { formatCount, formatRate, UNKNOWN } from '@/lib/format';
import { aggregate, useAppStore } from '@/store/useAppStore';

/**
 * The home screen: the whole system in one view.
 *
 * Top strip = telemetry, read left to right as one continuous instrument (connection → daemon →
 * bridge → rclone → throughput → conflicts), not four floating stat cards. Below it, one panel per
 * vault, each listing its folder pairs.
 */
export function DashboardScreen(): React.JSX.Element {
  const status = useAppStore((s) => s.status);
  const statusError = useAppStore((s) => s.statusError);
  const connection = useAppStore((s) => s.connection);
  const progress = useAppStore((s) => s.progress);
  const paused = useAppStore((s) => s.paused);
  const setRoute = useAppStore((s) => s.setRoute);
  const refresh = useAppStore((s) => s.refresh);
  const pendingAction = useAppStore((s) => s.pendingAction);
  const setPendingAction = useAppStore((s) => s.setPendingAction);

  const [addOpen, setAddOpen] = useState(false);
  const [unlockTarget, setUnlockTarget] = useState<VaultStatus | undefined>(undefined);
  const [settingsTarget, setSettingsTarget] = useState<VaultStatus | undefined>(undefined);
  const [deleteTarget, setDeleteTarget] = useState<VaultStatus | undefined>(undefined);
  const [editTarget, setEditTarget] = useState<FolderTarget | undefined>(undefined);
  const [removeTarget, setRemoveTarget] = useState<FolderTarget | undefined>(undefined);
  const [quotaTarget, setQuotaTarget] = useState<QuotaTarget | undefined>(undefined);

  // Another screen (or a remedy link) can ask for the add-folder flow directly.
  useEffect(() => {
    if (pendingAction === 'add-folder') {
      setPendingAction(undefined);
      setAddOpen(true);
    }
  }, [pendingAction, setPendingAction]);

  const totals = aggregate(status, progress);
  const summary = summariseDaemon(connection, status, totals);
  const vaults = status?.vaults ?? [];
  const anyFolders = vaults.some((vault) => vault.folders.length > 0);

  const syncEverything = async (): Promise<void> => {
    const unlocked = vaults.filter((vault) => vault.state === 'unlocked' && vault.folders.length > 0);
    if (unlocked.length === 0) {
      toast.error('No unlocked vault has folders to sync.');
      return;
    }
    const failures: string[] = [];
    for (const vault of unlocked) {
      const res = await api.syncNow(vault.id);
      if (!res.ok) failures.push(`${vault.name}: ${errorLine(res.error)}`);
    }
    if (failures.length === 0) toast.success(`Started ${unlocked.length} ${unlocked.length === 1 ? 'vault' : 'vaults'}.`);
    else toast.error(failures[0] ?? 'Some vaults did not start.');
    await refresh();
  };

  return (
    <>
      <TopBar
        title="Dashboard"
        subtitle={summary.detail}
        actions={
          <>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs"
              disabled={paused || vaults.length === 0}
              onClick={() => void syncEverything()}
              title={paused ? 'Syncing is paused on this device' : 'Start a run for every unlocked vault'}
            >
              <PlayCircle className="size-3.5" /> Sync everything
            </Button>
            <Button size="sm" className="h-7 text-xs" onClick={() => setAddOpen(true)}>
              <FolderPlus className="size-3.5" /> Add folder
            </Button>
          </>
        }
      />

      <div className="space-y-5 p-6">
        {/* ── telemetry strip ─────────────────────────────────────────────── */}
        <Panel className="px-4">
          <ReadoutStrip>
            <Readout
              label="Connection"
              lead={<Led tone={summary.tone} pulse={summary.busy} size={6} />}
              value={connection?.info.mode === 'tailscale' ? (connection.info.host ?? 'tailnet') : 'this device'}
              detail={connection?.info.mode === 'tailscale' ? `port ${connection.info.port ?? UNKNOWN} · bearer token` : 'Unix socket'}
            />
            <Readout
              label="Daemon"
              value={summary.label}
              detail={status !== undefined ? `v${status.version} · ${status.platform}` : 'not reporting'}
            />
            <Readout
              label="Bridge"
              lead={<Led tone={bridgeTone(status)} size={6} />}
              value={bridgeLabel(status)}
              detail={status?.bridge.restarts !== undefined && status.bridge.restarts > 0
                ? `${formatCount(status.bridge.restarts)} restarts`
                : (status?.bridge.url ?? 'no endpoint reported')}
            />
            <Readout
              label="rclone"
              value={status?.rclone.running === true ? 'Running' : 'Stopped'}
              detail={status?.rclone.version ?? 'version not reported'}
            />
            <Readout
              label="Throughput"
              value={totals.activeJobs > 0 ? formatRate(totals.speedBps) : '—'}
              detail={
                totals.activeJobs > 0
                  ? `${formatCount(totals.activeJobs)} ${totals.activeJobs === 1 ? 'folder' : 'folders'} active`
                  : 'nothing transferring'
              }
            />
            <Readout
              label="Conflicts"
              lead={totals.conflicts > 0 ? <Led tone="error" size={6} /> : undefined}
              value={formatCount(totals.conflicts)}
              detail={
                totals.conflicts > 0 ? (
                  <button
                    type="button"
                    onClick={() => setRoute('conflicts')}
                    className="text-signal hover:underline"
                  >
                    Both versions kept — review them
                  </button>
                ) : (
                  'nothing to decide'
                )
              }
            />
          </ReadoutStrip>
        </Panel>

        {/* ── things that are wrong, stated once ──────────────────────────── */}
        {statusError !== undefined ? (
          <ErrorNotice
            error={statusError}
            action={
              <Button size="xs" variant="secondary" onClick={() => void refresh()}>
                Try again
              </Button>
            }
          />
        ) : null}

        {status !== undefined && status.issues.length > 0 ? (
          <Panel className="border-state-warn/30 p-3">
            <p className="text-state-warn text-xs font-semibold">The daemon reported problems</p>
            <ul className="mt-1.5 space-y-1">
              {status.issues.map((issue) => (
                <li key={issue} className="selectable text-ink-2 text-2xs">
                  {issue}
                </li>
              ))}
            </ul>
            {status.bridge.healthy ? null : (
              <Button
                size="xs"
                variant="secondary"
                className="mt-2"
                onClick={() => {
                  void (async () => {
                    const res = await api.bridgeRestart();
                    if (!res.ok) toast.error(errorLine(res.error));
                    else toast.success('Bridge restarting.');
                    await refresh();
                  })();
                }}
              >
                Restart the bridge
              </Button>
            )}
          </Panel>
        ) : null}

        {/* Above the vault list, because a held folder is a thing the user must act on and the row
            it belongs to may be several panels down. */}
        <QuotaHoldNotice vaults={vaults} onReview={(v, pair) => setQuotaTarget({ vault: v, pair })} />

        {/* ── vaults ──────────────────────────────────────────────────────── */}
        <div className="space-y-3">
          <SectionLabel
            trailing={
              vaults.length > 0 ? (
                <span className="text-ink-3 numeric text-2xs">
                  {formatCount(totals.pairs)} {totals.pairs === 1 ? 'folder' : 'folders'} in{' '}
                  {formatCount(totals.vaults)} {totals.vaults === 1 ? 'vault' : 'vaults'}
                  {totals.needsResync > 0 ? (
                    <Chip tone="warn" className="ml-2">
                      {totals.needsResync} awaiting a baseline
                    </Chip>
                  ) : null}
                </span>
              ) : undefined
            }
          >
            Vaults
          </SectionLabel>

          {vaults.length === 0 ? (
            <Panel>
              <EmptyState
                icon={VaultIcon}
                title="Nothing is syncing yet"
                body="Pick a folder on this machine and LowScramble will keep it in step with Scramble Cloud — encrypted here, before it ever leaves. You choose the direction per folder."
                action={
                  <Button size="sm" onClick={() => setAddOpen(true)}>
                    <FolderPlus className="size-3.5" /> Add your first folder
                  </Button>
                }
              />
            </Panel>
          ) : (
            <>
              {vaults.map((vault) => (
                <VaultPanel
                  key={vault.id}
                  vault={vault}
                  onAddFolder={() => setAddOpen(true)}
                  onUnlock={setUnlockTarget}
                  onSettings={setSettingsTarget}
                  onDelete={setDeleteTarget}
                  onEditFolder={(v, pair: FolderPairStatus) => setEditTarget({ vault: v, pair })}
                  onRemoveFolder={(v, pair: FolderPairStatus) => setRemoveTarget({ vault: v, pair })}
                  onReviewFolder={(v, pair: FolderPairStatus) => setQuotaTarget({ vault: v, pair })}
                />
              ))}
              {!anyFolders ? (
                <p className="text-ink-3 px-1 text-2xs">
                  Your vaults exist but none of them has a folder on this device yet.
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>

      <AddFolderDialog open={addOpen} onOpenChange={setAddOpen} />
      <UnlockVaultDialog vault={unlockTarget} onOpenChange={(open) => (open ? undefined : setUnlockTarget(undefined))} />
      <VaultSettingsDialog vault={settingsTarget} onOpenChange={(open) => (open ? undefined : setSettingsTarget(undefined))} />
      <DeleteVaultDialog vault={deleteTarget} onOpenChange={(open) => (open ? undefined : setDeleteTarget(undefined))} />
      <EditFolderDialog target={editTarget} onOpenChange={(open) => (open ? undefined : setEditTarget(undefined))} />
      <RemoveFolderDialog target={removeTarget} onOpenChange={(open) => (open ? undefined : setRemoveTarget(undefined))} />
      <QuotaPlanDialog
        target={quotaTarget}
        onOpenChange={(open) => (open ? undefined : setQuotaTarget(undefined))}
        onExclude={(t) => setEditTarget(t)}
      />
    </>
  );
}
