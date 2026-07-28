import { useState } from 'react';
import { cn } from '@/lib/utils';
import type { UploadQuotaStatus } from '@lowscramble/ipc';
import { formatBytes, formatPercent, formatQuotaBytes, percentOf, UNKNOWN } from '@/lib/format';

/**
 * A faceplate readout: an engraved label with a value under it.
 *
 * Several of these in a row, separated by hairlines, are the top-of-dashboard telemetry strip.
 * Deliberately NOT four rounded stat cards — a console prints its readings on one continuous
 * surface, and the hairlines make them scan as one instrument.
 */
export function Readout({
  label,
  value,
  detail,
  lead,
  className,
}: {
  label: string;
  value: React.ReactNode;
  detail?: React.ReactNode;
  /** A small element (usually an LED) that sits before the value. */
  lead?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('min-w-0 px-4 py-3 first:pl-0', className)}>
      <p className="eyebrow">{label}</p>
      <p className="mt-1 flex items-center gap-1.5">
        {lead}
        <span className="numeric text-ink truncate text-base">{value}</span>
      </p>
      {detail !== undefined ? <p className="text-ink-3 mt-0.5 truncate text-2xs">{detail}</p> : null}
    </div>
  );
}

/** Horizontal group of readouts with hairline separators. */
export function ReadoutStrip({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('divide-line flex flex-wrap items-stretch divide-x', className)}>{children}</div>
  );
}

/**
 * A thin capacity meter. Used for account storage — and only there, so the shape stays meaningful.
 * When the quota is unknown the meter is not drawn at all rather than shown empty or full.
 */
export function StorageMeter({
  usedBytes,
  quotaBytes,
  className,
}: {
  usedBytes: number | undefined;
  quotaBytes: number | undefined;
  className?: string;
}): React.JSX.Element {
  const percent = percentOf(usedBytes, quotaBytes);
  const nearlyFull = percent !== undefined && percent >= 90;

  return (
    <div className={cn('space-y-1.5', className)}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="eyebrow">Account storage</span>
        <span className="numeric text-ink-2 text-2xs">{formatPercent(percent)}</span>
      </div>

      {percent === undefined ? (
        <p className="text-ink-3 text-2xs">
          {usedBytes === undefined
            ? 'The daemon has not reported usage yet.'
            : `${formatBytes(usedBytes)} used · quota not reported`}
        </p>
      ) : (
        <>
          <div
            className="bg-surface-3 h-1 w-full overflow-hidden rounded-full"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label="Account storage used"
          >
            <div
              className={cn('h-full rounded-full', nearlyFull ? 'bg-state-warn' : 'bg-signal')}
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="numeric text-ink-3 text-2xs">
            {formatBytes(usedBytes)} of {formatBytes(quotaBytes)}
          </p>
        </>
      )}
    </div>
  );
}

/** Label/value pair for dense definition lists (About, connection details, conflict sides). */
export function DataRow({
  label,
  value,
  mono = true,
  title,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  title?: string;
}): React.JSX.Element {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <dt className="text-ink-3 shrink-0 text-xs">{label}</dt>
      <dd
        className={cn('selectable min-w-0 truncate text-right text-xs', mono ? 'numeric' : '', 'text-ink-2')}
        {...(title !== undefined ? { title } : {})}
      >
        {value ?? UNKNOWN}
      </dd>
    </div>
  );
}

/**
 * The daily UPLOAD allowance — deliberately a second meter, not a variant of the storage one.
 *
 * They are different quantities with different units and different consequences: account storage is
 * how much is kept, this is how much may move in a rolling 24 hours. Sharing one component would
 * invite exactly the confusion the wording below exists to prevent.
 *
 * The tick marks the planning ceiling: the bar's full width is the real cap, and the gap between
 * the tick and the end is the headroom LowScramble deliberately never plans into.
 */
export function UploadAllowanceMeter({
  upload,
  className,
}: {
  upload: UploadQuotaStatus | undefined;
  className?: string;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  if (upload === undefined) {
    return (
      <div className={cn('space-y-1.5', className)}>
        <span className="eyebrow">Upload allowance</span>
        <p className="text-ink-3 text-2xs">The daemon has not reported upload usage yet.</p>
      </div>
    );
  }

  const percent = percentOf(upload.usedBytes, upload.capBytes) ?? 0;
  const ceilingPercent = Math.round(upload.ceilingFraction * 100);
  const overCeiling = percent >= ceilingPercent;
  const account = upload.source === 'account';

  return (
    <div className={cn('space-y-1.5', className)}>
      <div className="flex items-baseline justify-between gap-2">
        {/* "Upload allowance", NOT "Today's uploads": the window is a rolling 24 hours, not a
            calendar day, and a user who read "today" would expect it to clear at midnight. */}
        <span className="eyebrow">Upload allowance</span>
        <span className="numeric text-ink-2 text-2xs">{formatPercent(percent)}</span>
      </div>

      <div
        className="bg-surface-3 relative h-1 w-full overflow-hidden rounded-full"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label="Daily upload allowance used"
      >
        <div
          className={cn('h-full rounded-full', overCeiling ? 'bg-state-warn' : 'bg-signal')}
          style={{ width: `${String(Math.min(100, percent))}%` }}
        />
        <span
          className="bg-ink-3/60 absolute inset-y-0 w-px"
          style={{ left: `${String(ceilingPercent)}%` }}
          aria-hidden
        />
      </div>

      <p className="numeric text-ink-3 text-2xs">
        {formatQuotaBytes(upload.usedBytes)} of {formatQuotaBytes(upload.capBytes)} · plans stop at{' '}
        {formatQuotaBytes(upload.budgetBytes)}
      </p>

      {/* The wording follows the SOURCE, and the difference is not cosmetic — one is the account's
          own figure, the other is a floor. Saying "at least" about a real measurement would
          undersell it; stating a floor plainly would be a guess dressed as a fact. */}
      {account ? (
        <button
          type="button"
          onClick={() => setOpen((was) => !was)}
          className="text-ink-3 hover:text-ink-2 w-full text-left text-2xs underline-offset-2 hover:underline"
          aria-expanded={open}
          title="Reported by Scramble for the whole account. Click for the split by device."
        >
          Scramble’s own figure for the whole account{open ? ' ▴' : ' ▾'}
        </button>
      ) : (
        <p className="text-ink-3 text-2xs">
          At least {formatQuotaBytes(upload.usedBytes)} used — this device only. Scramble’s
          account-wide figure is not available right now, so another device may have used more.
        </p>
      )}

      {account && open && (
        <div className="border-line mt-1 space-y-0.5 border-l pl-2">
          <SplitRow label="This device" value={formatQuotaBytes(upload.thisDeviceBytes)} />
          {/* By subtraction, not by measurement — clamped at zero because the two figures come
              from different clocks and a small negative is arithmetic, not information. */}
          <SplitRow
            label="Other devices & apps"
            value={formatQuotaBytes(Math.max(0, upload.usedBytes - upload.thisDeviceBytes))}
          />
          <SplitRow label="Free right now" value={formatQuotaBytes(Math.max(0, upload.capBytes - upload.usedBytes))} />
          <p className="text-ink-3 pt-1 text-2xs">
            Only “This device” is measured here; the rest is the account total minus it, so it
            covers every other machine and Scramble’s own apps together.
          </p>
        </div>
      )}

      {upload.reservedBytes > 0 && (
        <p className="text-ink-3 text-2xs">
          {formatQuotaBytes(upload.reservedBytes)} more is committed to runs in progress.
        </p>
      )}
    </div>
  );
}

function SplitRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-ink-3 text-2xs">{label}</span>
      <span className="numeric text-ink-2 text-2xs">{value}</span>
    </div>
  );
}
