/**
 * Theme preference (system / light / dark).
 *
 * Persisted in `localStorage`, which is the only storage this renderer has: the preload bridge
 * deliberately exposes no generic key/value channel, and `DeviceSettingsPatch` in the control
 * contract has no theme field — so a theme cannot round-trip through the daemon without reshaping
 * a contract other tracks are coding against. If `localStorage` is unavailable (the production
 * window loads over `file://`), the preference simply falls back to `system` on next launch; it
 * never throws and never blocks rendering.
 */

export type ThemePref = 'system' | 'light' | 'dark';

const KEY = 'lowscramble.theme';

export function isThemePref(value: unknown): value is ThemePref {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function loadTheme(): ThemePref {
  try {
    const raw = window.localStorage.getItem(KEY);
    return isThemePref(raw) ? raw : 'system';
  } catch {
    return 'system';
  }
}

export function saveTheme(pref: ThemePref): void {
  try {
    window.localStorage.setItem(KEY, pref);
  } catch {
    /* Storage is unavailable — the preference stays in memory for this session only. */
  }
}

function prefersDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function resolveTheme(pref: ThemePref): 'light' | 'dark' {
  if (pref === 'system') return prefersDark() ? 'dark' : 'light';
  return pref;
}

/** Apply a preference to `<html>`. Returns the concrete theme that ended up active. */
export function applyTheme(pref: ThemePref): 'light' | 'dark' {
  const resolved = resolveTheme(pref);
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.style.colorScheme = resolved;
  return resolved;
}

/** Re-apply when the OS flips, but only while the preference is `system`. */
export function watchSystemTheme(onChange: () => void): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}
