import type { VaultMode } from '@lowscramble/core';
import { cn } from '@/lib/utils';

/**
 * The transfer lane — the signature element of this app.
 *
 * A folder row is not a label with a direction badge stuck on it; the row *is* a diagram of where
 * the bytes go. The lane sits between the local path and the remote path and draws the actual
 * relationship:
 *
 *   two-way  ◀━━━━━━━━▶   deletes propagate both ways
 *   backup    ━━━━━━━━▶   one way only, deletions land in the vault's trash
 *
 * While a run is in flight a pulse travels along the track in the direction data is moving (both
 * directions, offset, for two-way). Idle is a dotted hairline; a conflict breaks the track in the
 * middle, because a conflict genuinely *is* a break in the relationship.
 *
 * The lane is `aria-hidden`: it restates information the row already gives in words (the mode chip
 * and the row's own label), so a screen reader should not have to hear it twice.
 */

export type LaneState = 'idle' | 'active' | 'held' | 'conflict' | 'error' | 'disabled';

function Arrow({ dir, muted }: { dir: 'left' | 'right'; muted: boolean }): React.JSX.Element {
  return (
    <span
      className={cn(
        'block size-0 shrink-0 border-y-[3.5px] border-y-transparent',
        dir === 'right' ? 'border-l-[5px] border-l-current' : 'border-r-[5px] border-r-current',
        muted ? 'opacity-40' : 'opacity-90',
      )}
    />
  );
}

export function Lane({
  mode,
  state,
  className,
}: {
  mode: VaultMode;
  state: LaneState;
  className?: string;
}): React.JSX.Element {
  const twoWay = mode === 'sync';
  const active = state === 'active';
  const broken = state === 'conflict' || state === 'error';
  const muted = state === 'disabled';

  // `held` is amber and, unlike `conflict`, does NOT break the track: the relationship between the
  // two sides is intact — nothing was transferred and nothing was changed. Only the movement is
  // paused, waiting on a person.
  const tone = broken
    ? 'text-state-error'
    : active
      ? 'text-signal'
      : state === 'held'
        ? 'text-state-warn'
        : muted
          ? 'text-state-offline'
          : 'text-ink-3';

  return (
    <span
      aria-hidden="true"
      className={cn('flex min-w-[52px] flex-1 items-center gap-[3px] px-1', tone, className)}
    >
      {twoWay ? <Arrow dir="left" muted={muted} /> : null}

      <span className="relative h-[3px] flex-1 overflow-hidden rounded-full">
        {/* The track itself: dotted when nothing is moving, solid while it is. */}
        <span
          className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2"
          style={{
            background: active
              ? 'currentColor'
              : 'repeating-linear-gradient(90deg, currentColor 0 2px, transparent 2px 5px)',
            opacity: active ? 0.35 : muted ? 0.35 : 0.55,
          }}
        />

        {broken ? (
          // A conflict is a gap in the lane, not a colour swap on a continuous one.
          <span className="bg-bg absolute top-1/2 left-1/2 h-[7px] w-3 -translate-x-1/2 -translate-y-1/2" />
        ) : null}

        {active ? (
          <>
            <span
              className="absolute inset-y-0 left-0 w-1/3 rounded-full bg-current"
              style={{ animation: 'ls-lane-flow 1.5s linear infinite' }}
            />
            {twoWay ? (
              <span
                className="absolute inset-y-0 left-0 w-1/3 rounded-full bg-current opacity-60"
                style={{ animation: 'ls-lane-flow 1.5s linear infinite reverse', animationDelay: '0.45s' }}
              />
            ) : null}
          </>
        ) : null}
      </span>

      <Arrow dir="right" muted={muted} />
    </span>
  );
}

/**
 * The bottom-edge progress hairline. Determinate when the daemon knows the total, an indeterminate
 * sweep when it does not — rclone frequently does not, and a fake 100% would be a lie.
 */
export function ProgressHairline({
  percent,
  tone = 'signal',
  className,
}: {
  percent: number | undefined;
  tone?: 'signal' | 'error';
  className?: string;
}): React.JSX.Element {
  const color = tone === 'error' ? 'bg-state-error' : 'bg-signal';
  return (
    <span
      className={cn('bg-line-strong absolute inset-x-0 bottom-0 block h-[2px] overflow-hidden', className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent !== undefined ? { 'aria-valuenow': percent } : {})}
      aria-label={percent === undefined ? 'Transfer in progress, size unknown' : 'Transfer progress'}
    >
      {percent === undefined ? (
        <span
          className={cn('absolute inset-y-0 left-0 w-1/4', color)}
          style={{ animation: 'ls-sweep 1.6s ease-in-out infinite' }}
        />
      ) : (
        <span
          className={cn('absolute inset-y-0 left-0 transition-[width] duration-300 ease-out', color)}
          style={{ width: `${percent}%` }}
        />
      )}
    </span>
  );
}
