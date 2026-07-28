import { useCallback, useEffect, useRef, useState } from 'react';
import type { FsEntry } from '@lowscramble/ipc';
import { Check, ChevronRight, CornerLeftUp, Folder, HardDrive, Loader2, Lock, MonitorSmartphone } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { pathSegments } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Browses the **daemon's** filesystem, not this computer's.
 *
 * This is the reason the control contract has `fs.roots`/`fs.list` at all: when the daemon runs on
 * another tailnet machine, a native OS dialog would show the wrong disks entirely and silently
 * produce a folder pair pointing at a path that does not exist on the syncing host. So the remote
 * case is the default here, and the native picker is offered only as a shortcut when the daemon
 * happens to be local.
 *
 * Selection model: **the folder you are looking at is the folder you will sync.** Clicking a row
 * enters it; there is no separate "select" checkbox to disagree with the breadcrumb.
 */
export function FolderBrowser({
  value,
  onChange,
  hostLabel,
  allowNativePicker,
  className,
}: {
  value: string | undefined;
  onChange: (path: string) => void;
  /** Which machine's disks these are — stated permanently, because it is easy to forget. */
  hostLabel: string;
  allowNativePicker: boolean;
  className?: string;
}): React.JSX.Element {
  const [cwd, setCwd] = useState<string | undefined>(value);
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [parent, setParent] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DescribedError | undefined>(undefined);
  const [typed, setTyped] = useState('');
  const requestId = useRef(0);

  const load = useCallback(async (target: string | undefined): Promise<void> => {
    const id = ++requestId.current;
    setLoading(true);
    setError(undefined);

    const res = target === undefined ? await api.fsRoots() : await api.fsList(target);
    // A slower earlier request must never overwrite a newer one's result.
    if (id !== requestId.current) return;

    if (!res.ok || res.data === undefined) {
      setError(describeError(res.error));
      setEntries([]);
      setLoading(false);
      return;
    }

    if ('roots' in res.data) {
      setEntries(res.data.roots);
      setParent(undefined);
      setCwd(undefined);
      setTyped('');
      // The drive list is NOT a selection. Clearing the caller's value here is load-bearing:
      // without it, walking back up to the roots left the wizard holding the last folder visited
      // while this panel said "pick a folder", and Continue would happily add a pair the user had
      // just navigated away from.
      onChange('');
    } else {
      setEntries(res.data.entries);
      setParent(res.data.parent);
      setCwd(res.data.path);
      setTyped(res.data.path);
      onChange(res.data.path);
    }
    setLoading(false);
  }, [onChange]);

  useEffect(() => {
    void load(value);
    // Deliberately runs once: the browser owns its own cursor after mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const directories = entries.filter((entry) => entry.isDirectory);
  const crumbs = cwd === undefined ? [] : pathSegments(cwd);

  return (
    <div className={cn('flex min-h-0 flex-col gap-2', className)}>
      {/* Whose disks am I looking at? */}
      <div className="text-ink-3 flex items-center gap-1.5 text-2xs">
        <MonitorSmartphone className="size-3" aria-hidden="true" />
        Browsing <span className="numeric text-ink-2">{hostLabel}</span>
        {allowNativePicker ? (
          <Button
            variant="link"
            size="sm"
            className="text-signal h-auto p-0 text-2xs"
            onClick={() => {
              void (async () => {
                const picked = await api.pickLocalFolder();
                if (picked !== null) await load(picked);
              })();
            }}
          >
            Use the system dialog instead
          </Button>
        ) : null}
      </div>

      {/* Breadcrumb — every ancestor is one click away. */}
      <div className="border-line bg-surface-2 flex items-center gap-1 overflow-x-auto rounded-md border px-2 py-1">
        <button
          type="button"
          onClick={() => void load(undefined)}
          className="text-ink-3 hover:text-ink shrink-0 rounded p-0.5 transition-colors"
          title="All drives"
          aria-label="All drives"
        >
          <HardDrive className="size-3" />
        </button>
        {crumbs.map((crumb, index) => (
          <span key={crumb.path} className="flex shrink-0 items-center gap-1">
            <ChevronRight className="text-ink-3 size-3" aria-hidden="true" />
            <button
              type="button"
              onClick={() => void load(crumb.path)}
              className={cn(
                'numeric rounded px-1 text-2xs transition-colors',
                index === crumbs.length - 1 ? 'text-ink font-medium' : 'text-ink-2 hover:text-ink',
              )}
            >
              {crumb.label}
            </button>
          </span>
        ))}
      </div>

      {/* The list. */}
      <div className="border-line bg-surface h-56 min-h-0 overflow-y-auto rounded-md border">
        {loading ? (
          <p className="text-ink-3 flex items-center gap-2 px-3 py-3 text-xs">
            <Loader2 className="size-3 animate-spin" aria-hidden="true" /> Listing folders…
          </p>
        ) : error !== undefined ? (
          <ErrorNotice
            error={error}
            className="m-2"
            action={
              <Button size="sm" variant="secondary" className="h-6 text-2xs" onClick={() => void load(cwd)}>
                Try again
              </Button>
            }
          />
        ) : (
          <ul className="p-1">
            {parent !== undefined ? (
              <li>
                <button
                  type="button"
                  onClick={() => void load(parent)}
                  className="text-ink-2 hover:bg-surface-2 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors"
                >
                  <CornerLeftUp className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="numeric">..</span>
                </button>
              </li>
            ) : null}

            {directories.length === 0 ? (
              <li className="text-ink-3 px-3 py-3 text-xs">
                {cwd === undefined
                  ? 'The daemon reported no drives.'
                  : 'No sub-folders here. This folder can still be synced as it is.'}
              </li>
            ) : (
              directories.map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    disabled={!entry.readable}
                    onClick={() => void load(entry.path)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors',
                      entry.readable
                        ? 'text-ink hover:bg-surface-2'
                        : 'text-ink-3 cursor-not-allowed opacity-60',
                    )}
                    title={entry.readable ? entry.path : `${entry.path} — the daemon cannot read this folder`}
                  >
                    {entry.readable ? (
                      <Folder className="text-ink-3 size-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className="numeric flex-1 truncate">{entry.name}</span>
                    {entry.readable ? (
                      <ChevronRight className="text-ink-3 size-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <span className="text-2xs">no access</span>
                    )}
                  </button>
                </li>
              ))
            )}
          </ul>
        )}
      </div>

      {/*
       * State the selection outright. The breadcrumb implies it, but "the folder you are looking at
       * is the folder you will sync" is a rule the user has to be told once, not made to infer —
       * and at the drive list there is no selection at all, which the Continue button alone would
       * only communicate by staying stubbornly grey.
       */}
      <div
        className={cn(
          'flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-2xs',
          cwd === undefined ? 'border-line text-ink-3' : 'border-signal/40 bg-signal-wash text-ink',
        )}
      >
        {cwd === undefined ? (
          'Open a drive and pick the folder you want to sync.'
        ) : (
          <>
            <Check className="text-signal size-3 shrink-0" aria-hidden="true" />
            <span className="shrink-0">This folder will sync:</span>
            <span className="numeric selectable min-w-0 flex-1 truncate" title={cwd}>
              {cwd}
            </span>
          </>
        )}
      </div>

      {/* Typing a path is faster than clicking twelve times, and network shares often need it. */}
      <div className="flex items-center gap-2">
        <Input
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && typed.trim() !== '') void load(typed.trim());
          }}
          placeholder="Or type a path on the daemon and press Enter"
          className="numeric h-7 text-xs"
          autoComplete="off"
          spellCheck={false}
          aria-label="Path on the daemon"
        />
        <Button
          size="sm"
          variant="secondary"
          className="h-7 shrink-0 text-xs"
          disabled={typed.trim() === ''}
          onClick={() => void load(typed.trim())}
        >
          Go
        </Button>
      </div>
    </div>
  );
}
