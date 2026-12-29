import type { RestorePointInfo } from '@lowscramble/ipc';

/** The newest restore point worth offering (the list is newest first): never one marked as damaged. */
export function newestGoodPoint(points: readonly RestorePointInfo[]): RestorePointInfo | undefined {
  return points.find((p) => p.damaged !== true);
}
