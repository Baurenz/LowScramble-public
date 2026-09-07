import { toast } from 'sonner';
import { api } from '@/lib/api';
import { middleTruncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/useAppStore';

/**
 * A filesystem path.
 *
 * Paths are the actual content of this app, so they get the mono face, tabular figures, and
 * middle truncation — the head says which disk or home it is on, the tail says which folder, and
 * the middle is the part nobody reads. The full path is always in `title` and always selectable.
 *
 * Clicking opens it in the OS file manager — but only while `path` is actually a local filesystem
 * path (`local`, default `true`) AND the daemon this window is driving is on THIS machine
 * (`connection.info.mode === 'local'`). A tailnet daemon's path belongs to a different machine's
 * filesystem; opening it here would hit whatever coincidentally exists at that path on this one
 * instead. Pass `local={false}` for anything that isn't a real local path at all — a remote SSH
 * target's subpath, say — so it never gets offered as clickable in the first place; the main
 * process's own path check would refuse it anyway (it isn't absolute), but that refusal reads as a
 * bug ("Not a valid local path") rather than the simple non-interactive text it should have been.
 *
 * `openAs` decouples what is SHOWN from what is OPENED: pass it when `path` itself isn't openable
 * (e.g. an SFTP-relative remote subpath) but an equivalent real path is known some other way (e.g.
 * a UNC mirror of the same remote share). When set, clicking is always offered — a UNC path is
 * never daemon-relative (it names its host explicitly), so it doesn't need the `local`/connection
 * gating `path` does; the main process re-validates it regardless of what this component decides.
 */
export function PathText({
  path,
  max = 44,
  className,
  prefix,
  local = true,
  openAs,
}: {
  path: string;
  max?: number;
  className?: string;
  /** A dimmed lead-in, e.g. the vault name before a remote subpath. */
  prefix?: string;
  /** Set `false` when `path` is not a real local filesystem path (e.g. a remote SSH target's subpath). */
  local?: boolean;
  /** Open THIS instead of `path` when clicked — see the module doc above. */
  openAs?: string;
}): React.JSX.Element {
  const shown = middleTruncate(path, max);
  const title = prefix === undefined ? path : `${prefix}${path}`;
  const isLocal = useAppStore((s) => local && s.connection?.info.mode === 'local');
  const clickTarget = openAs ?? (isLocal ? path : undefined);
  const content = (
    <>
      {prefix !== undefined ? <span className="text-ink-3">{prefix}</span> : null}
      {shown}
    </>
  );

  if (clickTarget === undefined) {
    return (
      <span className={cn('numeric selectable truncate', className)} title={title}>
        {content}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={cn('numeric selectable hover:text-ink hover:underline truncate text-left', className)}
      title={`${title} — click to open in Explorer`}
      onClick={() => {
        void api.app.openLocalPath(clickTarget).then((res) => {
          if (!res.ok) toast.error(res.error ?? `Could not open ${clickTarget}.`);
        });
      }}
    >
      {content}
    </button>
  );
}

/** A remote subpath, always shown relative to its vault so "where does this land" is unambiguous. */
export function RemotePath({
  vaultName,
  subpath,
  max = 34,
  className,
}: {
  vaultName: string;
  subpath: string;
  max?: number;
  className?: string;
}): React.JSX.Element {
  const shown = subpath === '' ? '(vault root)' : middleTruncate(subpath, max);
  return (
    <span
      className={cn('numeric selectable truncate', className)}
      title={`${vaultName}/${subpath}`}
    >
      <span className="text-ink-3">{vaultName}/</span>
      {shown}
    </span>
  );
}
