import { middleTruncate } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * A filesystem path.
 *
 * Paths are the actual content of this app, so they get the mono face, tabular figures, and
 * middle truncation — the head says which disk or home it is on, the tail says which folder, and
 * the middle is the part nobody reads. The full path is always in `title` and always selectable.
 */
export function PathText({
  path,
  max = 44,
  className,
  prefix,
}: {
  path: string;
  max?: number;
  className?: string;
  /** A dimmed lead-in, e.g. the vault name before a remote subpath. */
  prefix?: string;
}): React.JSX.Element {
  const shown = middleTruncate(path, max);
  return (
    <span className={cn('numeric selectable truncate', className)} title={prefix === undefined ? path : `${prefix}${path}`}>
      {prefix !== undefined ? <span className="text-ink-3">{prefix}</span> : null}
      {shown}
    </span>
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
