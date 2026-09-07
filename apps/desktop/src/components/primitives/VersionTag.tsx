import type { BuildStamp } from '@lowscramble/ipc';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatAbsolute } from '@/lib/format';
import { shortCommit } from '@/lib/ipcGuards';
import { cn } from '@/lib/utils';

/**
 * A version number that says WHOSE it is, and — on hover — WHICH build it is.
 *
 * Two problems, one component:
 *
 * 1. **Whose.** This window can be driving a daemon on another machine, so at any moment there are
 *    two versions on screen: this app's and that daemon's. Until every workspace shared a version
 *    they differed by accident (a 0.3.0 app printing a 0.0.0 daemon); now they differ only when
 *    they really are different builds — which makes an unlabelled number *more* misleading, not
 *    less. `label` is therefore required, and `lead` puts the word next to the number wherever
 *    there is no column header already saying it.
 * 2. **Which.** With one version across the repo, `v0.3.0` no longer identifies a build at all.
 *    The stamp behind the hover — build time first, since that is the question people actually
 *    ask, then the commit — is what distinguishes two artefacts that share a number.
 *
 * A missing stamp is a first-class state, not an error: an older daemon over the tailnet has no
 * such field, and a build made without the generator has no stamp. Both say so plainly rather than
 * rendering a blank tooltip or (worse) an "Invalid Date".
 */
export function VersionTag({
  label,
  lead,
  version,
  build,
  className,
}: {
  /** The artefact this version belongs to — `Daemon`, `Desktop app`. Heads the tooltip. */
  label: string;
  /** Optional inline prefix before the number, for places with no column header (the rail). */
  lead?: string;
  version: string | undefined;
  build: BuildStamp | undefined;
  className?: string;
}): React.JSX.Element {
  const shown = version === undefined || version === '' ? 'unknown' : `v${version}`;
  const commit = shortCommit(build);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/*
          A <span>, not a button: this renders inside the rail's device-switcher button, and a
          nested button would be invalid HTML and steal the click that opens the switcher. The
          dotted underline is the only affordance saying there is more here on hover.
        */}
        <span
          className={cn(
            'decoration-ink-3/60 cursor-help whitespace-nowrap underline decoration-dotted underline-offset-2',
            className,
          )}
        >
          {lead !== undefined ? `${lead} ` : ''}
          {shown}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        <span className="block font-medium">
          {label} {shown}
        </span>
        {build === undefined ? (
          <span className="mt-1 block opacity-80">
            No build stamp — this artefact was not produced by a full build, or it comes from a
            daemon older than build stamps.
          </span>
        ) : (
          <>
            {/* Absolute local time, never "3 d ago": the question is which build this is, and a
                relative label cannot be compared against another machine's. */}
            <span className="mt-1 block opacity-80">Built {formatAbsolute(build.builtAt)}</span>
            <span className="numeric mt-0.5 block opacity-70">
              {commit === 'unknown' ? 'commit unknown' : `commit ${commit}`}
              {build.dirty === true ? ' · uncommitted changes' : ''}
            </span>
          </>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The same facts as the tooltip, as plain visible text — `4454c3f · 21 Aug 2026, 03:07:39`.
 *
 * A hover is the quick answer, but it is mouse-only (the rail's tag is a `<span>` nested inside the
 * device-switcher button, which cannot also be a focusable trigger). So the About panel states the
 * build outright: reachable by keyboard and screen reader, and selectable for pasting into a bug
 * report, which is the situation where anyone actually needs the sha.
 */
export function buildSummary(build: BuildStamp | undefined): string {
  if (build === undefined) return 'unstamped';
  const commit = shortCommit(build) ?? 'unknown';
  return `${commit}${build.dirty === true ? ' (uncommitted)' : ''} · ${formatAbsolute(build.builtAt)}`;
}
