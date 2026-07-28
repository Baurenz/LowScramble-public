/** The renderer's own view of OS-level network connectivity — distinct from daemon reachability. */
export function isOnline(): boolean {
  return navigator.onLine;
}
