import type { LowScrambleBridge } from '../../electron/bridge-api';

/**
 * The renderer's single entry point to anything privileged.
 *
 * `window.lowscramble` is injected by the preload. There is no fallback: every screen in this app
 * is a view onto a daemon, so running without the bridge is a hard failure state the UI names
 * explicitly rather than a degraded mode it pretends to work in.
 *
 * Formatting lives in `lib/format.ts`; error interpretation in `lib/errors.ts`.
 */
export const api: LowScrambleBridge = window.lowscramble;

export function hasBridge(): boolean {
  return typeof window !== 'undefined' && window.lowscramble !== undefined;
}
