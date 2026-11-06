import type { DaemonStatus } from '@lowscramble/ipc';
import type { ConnectionStatus } from '../../electron/bridge-api';
import type { Tone } from '@/store/useAppStore';

/**
 * The single place that decides "what state is this whole thing in".
 *
 * Two independent facts have to collapse into one answer: whether *this app* can reach a daemon
 * (`ConnectionStatus`, owned by the main process) and what that daemon says about *itself*
 * (`DaemonStatus.health`). Connection loses first — a daemon that says "ready" is irrelevant if we
 * cannot talk to it.
 */
export interface DaemonSummary {
  tone: Tone;
  /** Two or three words, shown next to the LED. */
  label: string;
  /** One sentence of context. Never a stack trace. */
  detail: string;
  /** True while something is legitimately in flight — the LED breathes. */
  busy: boolean;
}

export function summariseDaemon(
  connection: ConnectionStatus | undefined,
  status: DaemonStatus | undefined,
  totals: { activeJobs: number; errored: number; conflicts: number; pendingDecisions?: number },
): DaemonSummary {
  const { activeJobs, errored, conflicts } = totals;
  const pendingDecisions = totals.pendingDecisions ?? 0;
  const target =
    connection?.info.mode === 'tailscale'
      ? `${connection.info.host ?? 'tailnet host'}:${connection.info.port ?? ''}`.replace(/:$/, '')
      : 'this device';

  switch (connection?.state) {
    case undefined:
    case 'disconnected':
      return {
        tone: 'offline',
        label: 'Not connected',
        detail: `No daemon reachable at ${target}.`,
        busy: false,
      };
    case 'connecting':
      return { tone: 'sync', label: 'Connecting', detail: `Reaching the daemon at ${target}.`, busy: true };
    case 'error':
      return {
        tone: 'error',
        label: 'Unreachable',
        detail: connection.lastError ?? `The daemon at ${target} did not answer.`,
        busy: false,
      };
    default:
      break;
  }

  if (status === undefined) {
    return { tone: 'warn', label: 'No status', detail: 'Connected, but the daemon has not reported its state.', busy: false };
  }

  switch (status.health) {
    case 'starting':
      return { tone: 'sync', label: 'Starting', detail: 'The daemon is bringing up its bridge and rclone.', busy: true };
    case 'logged-out':
      return { tone: 'warn', label: 'Signed out', detail: 'The daemon has no usable Scramble session.', busy: false };
    case 'degraded':
      // Scramble's own API is down: the one "degraded" nobody on this device can do anything about,
      // and the one that heals by itself. Said plainly rather than as a fault with a to-do.
      // Only when it is the SOLE issue: with a second one (rclone down, keystore locked) the header
      // must not claim nothing is wrong here — fall through to the generic text, which leads with it.
      if (status.bridge?.condition === 'upstream-down' && status.issues.length <= 1) {
        // "Nothing is wrong on this device" would be false next to a conflict or a held folder that
        // only the user can settle — those are not caused by the outage and are not cured by it ending.
        const waitingOnYou = conflicts > 0 || pendingDecisions > 0;
        return {
          tone: 'warn',
          label: 'Scramble is down',
          detail: waitingOnYou
            ? 'Scramble Cloud is not answering; syncing resumes by itself when it is back. A conflict or a held folder still needs your decision.'
            : 'Scramble Cloud is not answering. Nothing is wrong on this device — syncing resumes by itself when it is back.',
          busy: false,
        };
      }
      return {
        tone: 'warn',
        label: 'Degraded',
        detail: status.issues[0] ?? 'The daemon reported a problem but did not name it.',
        busy: false,
      };
    default:
      break;
  }

  if (activeJobs > 0) {
    return {
      tone: 'sync',
      label: 'Syncing',
      detail: `${activeJobs} ${activeJobs === 1 ? 'folder is' : 'folders are'} running.`,
      busy: true,
    };
  }
  if (conflicts > 0) {
    return {
      tone: 'error',
      label: 'Needs a decision',
      detail: `${conflicts} ${conflicts === 1 ? 'file changed' : 'files changed'} on both sides. Both versions are kept until you choose.`,
      busy: false,
    };
  }
  if (errored > 0) {
    return {
      tone: 'error',
      label: 'Last run failed',
      detail: `${errored} ${errored === 1 ? 'folder' : 'folders'} ended in an error. Nothing was deleted.`,
      busy: false,
    };
  }
  // After `errored` and before `Ready`. Without this branch the header read "Everything is up to
  // date" while a folder sat declined — the top-of-app symptom of the whole bug. `warn`, not
  // `error`: nothing broke, nothing was uploaded, and nothing on either side was changed.
  if (pendingDecisions > 0) {
    const one = pendingDecisions === 1;
    return {
      tone: 'warn',
      label: 'Waiting on you',
      detail:
        `${pendingDecisions} ${one ? 'folder is' : 'folders are'} held until you decide how to fit ` +
        `${one ? 'it' : 'them'} into the daily upload allowance. Nothing was uploaded and nothing was changed.`,
      busy: false,
    };
  }
  return { tone: 'ok', label: 'Ready', detail: 'Everything is up to date.', busy: false };
}

/**
 * Bridge health as its own LED — it fails independently of the daemon around it.
 *
 * `starting` is a working state, not a failure: painting it red told the user something was broken
 * about a bridge that was simply booting, every single time the daemon came up. `saturated` is the
 * same kind of lie in the other direction — the bridge is flat out *because* it is moving their
 * data. Both get `sync`, which is what "in flight" looks like everywhere else in the app.
 */
export function bridgeTone(status: DaemonStatus | undefined): Tone {
  const bridge = status?.bridge;
  if (bridge === undefined) return 'offline';
  if (!bridge.running) return 'offline';
  if (bridge.condition === 'starting' || bridge.condition === 'saturated') return 'sync';
  // The bridge itself is fine; the cloud behind it is not. Amber, not the red of a broken bridge.
  if (bridge.condition === 'upstream-down') return 'warn';
  return bridge.healthy ? 'ok' : 'error';
}

export function bridgeLabel(status: DaemonStatus | undefined): string {
  const bridge = status?.bridge;
  if (bridge === undefined) return 'Not reported';
  if (!bridge.running) return 'Stopped';
  switch (bridge.condition) {
    case 'starting':
      return 'Starting';
    // Named rather than folded into "Healthy": it explains a throughput reading that looks stalled,
    // and it is the single-core ceiling of ADR-0011 being visible rather than mysterious.
    case 'saturated':
      return 'Busy';
    case 'auth-failed':
      return 'Wrong password';
    case 'logged-out':
      return 'Signed out';
    case 'upstream-down':
      return 'Scramble down';
    default:
      return bridge.healthy ? 'Healthy' : 'Unhealthy';
  }
}
