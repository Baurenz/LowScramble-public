import { createServer } from 'node:net';

/**
 * Ask the OS for a free loopback TCP port: bind `127.0.0.1:0`, read the assigned port, release it.
 *
 * Used for the desktop daemon's isolated Scramble bridge, which must NOT fight the default `:1900`
 * a user's manual `scramble-cli webdav` mount may already hold (ADR-0011: one bridge per state dir).
 * `scramble-cli webdav` needs a concrete `-p <port>` (unlike `rclone`, which accepts `:0`), so the
 * port is resolved here and handed to the bridge. There is a tiny race between release and the
 * bridge re-binding it; on loopback, immediately reused, it is not worth a heavier scheme.
 */
export async function freeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('could not determine a free port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}
