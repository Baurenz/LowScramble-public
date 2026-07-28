import { useState } from 'react';
import { ChevronRight, Gauge, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { diag } from '@lowscramble/core';
import { Button } from '@/components/ui/button';
import { Panel } from '@/components/primitives/Panel';
import { api } from '@/lib/api';
import { errorLine } from '@/lib/errors';
import { cn } from '@/lib/utils';

/**
 * Geek mode — the measurement surface.
 *
 * Collapsed by default so the ordinary Settings screen stays calm; everything expensive or
 * confusing lives behind the disclosure.
 *
 * **The rendering rule that matters here:** a leg with no `bytesPerSecond` renders as "failed",
 * never as `0 MB/s`. `packages/core/src/diag/speedtest.ts` deliberately omits the field rather than
 * zeroing it, precisely so this component cannot accidentally paint a fabricated number — see that
 * module's doc comment.
 */

const PROBE_BYTES = 8 * 1024 * 1024;

const LEG_LABEL: Record<diag.SpeedLegName, string> = {
  'bridge-up': 'Upload through the bridge',
  'bridge-down': 'Download through the bridge',
  'link-down': 'Internet download',
  'link-up': 'Internet upload',
};

function rateLabel(sample: diag.SpeedSample): string {
  // Absent rate == unmeasured. Never substitute a zero.
  if (!sample.ok || sample.bytesPerSecond === undefined) return 'failed';
  return `${(sample.bytesPerSecond / 1e6).toFixed(1)} MB/s`;
}

export function GeekMode(): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<diag.SpeedTestReport | undefined>();

  const run = (): void => {
    void (async () => {
      setRunning(true);
      try {
        const res = await api.diagSpeedtest(PROBE_BYTES);
        if (!res.ok) {
          toast.error(errorLine(res.error));
          return;
        }
        setReport(res.data?.report);
      } finally {
        setRunning(false);
      }
    })();
  };

  return (
    <Panel className="p-4">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 text-left"
      >
        <ChevronRight className={cn('size-3 transition-transform', open && 'rotate-90')} />
        <Gauge className="size-3.5" />
        <span className="text-ink text-xs">Geek mode</span>
        <span className="text-ink-3 text-2xs ml-auto">measure this device</span>
      </button>

      {open ? (
        <div className="mt-3 space-y-3 border-line border-t pt-3">
          <p className="text-ink-3 text-2xs">
            Times this machine's own Scramble bridge — the part that actually limits sync speed.
            Uploads an {(PROBE_BYTES / 1e6).toFixed(0)} MB test file, reads it back, then deletes
            it. <span className="text-ink-2">The upload counts against the daily 70 GB quota</span>,
            so this only runs when you press the button. It is refused while a sync is running,
            because that would measure contention instead of capacity.
          </p>

          <Button size="xs" variant="secondary" disabled={running} onClick={run}>
            {running ? <Loader2 className="size-3 animate-spin" /> : <Gauge className="size-3" />}
            {running ? 'Measuring…' : 'Run speed test'}
          </Button>

          {report ? (
            <div className="space-y-1">
              {report.samples.map((sample) => (
                <div key={sample.leg} className="flex items-baseline gap-2">
                  <span className="text-ink-2 text-2xs flex-1">{LEG_LABEL[sample.leg]}</span>
                  <span
                    className={cn(
                      'numeric text-xs',
                      sample.ok ? 'text-ink' : 'text-state-error',
                    )}
                  >
                    {rateLabel(sample)}
                  </span>
                </div>
              ))}
              <p className="text-ink-3 text-2xs pt-1">
                {(report.probeBytes / 1e6).toFixed(0)} MB sample ·{' '}
                {new Date(report.at).toLocaleTimeString()}
                {report.samples.some((s) => s.tooShort)
                  ? ' · sample too short to be representative'
                  : ''}
              </p>
              {report.contended === true ? (
                <p className="text-state-warn text-2xs">
                  A sync started while this was running — these numbers show contention, not
                  capacity. Run it again when idle.
                </p>
              ) : null}
              {report.samples
                .filter((s) => !s.ok && s.error !== undefined)
                .map((s) => (
                  <p key={`${s.leg}-err`} className="selectable text-state-error text-2xs">
                    {LEG_LABEL[s.leg]}: {s.error}
                  </p>
                ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}
