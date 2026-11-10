import { api } from '@/lib/api';

/**
 * Ask a daemon whether it answers, WITHOUT touching the connection this window is driving.
 *
 * Returns `undefined` when it answered, otherwise a sentence saying why not.
 *
 * Why this exists: `connection.set` persists the new target BEFORE it reconnects. Switching to a
 * daemon that is down therefore leaves the window pointed at a dead host — the app falls to the
 * connect screen and comes back to the same dead host on every launch. Every "open this device"
 * path (Home, the device switcher) checks here first and only switches to a daemon that answered.
 */
export async function whyUnreachable(via: { host?: string | undefined; port?: number | undefined }): Promise<string | undefined> {
  const res = await api.fetchDeviceStatus(
    via.host === undefined
      ? { mode: 'local' }
      : { mode: 'tailscale', host: via.host, ...(via.port !== undefined ? { port: via.port } : {}) },
  );
  return res.ok && res.data !== undefined ? undefined : (res.error?.message ?? 'The device did not answer.');
}
