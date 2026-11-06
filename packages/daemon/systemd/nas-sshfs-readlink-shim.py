#!/usr/bin/python3
"""sshfs `ssh_command` shim: make Synology symlinks readable over SFTP.

WHY THIS EXISTS
    A Synology's SFTP server presents the shares under a *virtual* root (`/share/x`) for `stat`,
    `lstat` and `realpath` — but answers `SSH_FXP_READLINK` against the REAL filesystem, so
    `readlink /share/x/link` is ENOENT while `readlink /volume1/share/x/link` returns the
    target (verified live 2026-10-01 against a Synology DiskStation on DSM 7, with a raw SFTP client).

    sshfs can only ever ask with the virtual path, so on a mount of this NAS **every symlink is
    unreadable**: `lstat` says "symlink", `readlink` says "no such file or directory", and restic
    reports `incomplete metadata for <path>: readlink <path>: no such file or directory` for each
    one. The machine backup of the NAS then finishes `incomplete` for ever (3,095 of them on the
    first full run — a 2023 `node_modules/.bin`). The data is fine; only this one request is wrong.

WHAT IT DOES
    Sits between sshfs and `ssh`, and rewrites the path of READLINK requests (and ONLY those) from
    `/<share>/…` to `<real root>/<share>/…`. Everything else — in particular all file data, which
    flows server→client — is passed through untouched; the server→client direction does not go
    through this process at all (`ssh` inherits our stdout).

        sshfs -o ssh_command=/…/nas-sshfs-readlink-shim.py … user@nas:/share /mnt/nas/share

    `NAS_SFTP_REAL_ROOT` (default `/volume1`) names the real root. A path that already starts with
    it is left alone, so the shim is idempotent.

WHY PYTHON, NOT NODE
    A systemd *user* manager's PATH never includes nvm, so `node` is invisible to the mount unit —
    the same trap `launch.sh` exists for. `/usr/bin/python3` is not.
"""

import os
import select
import signal
import struct
import subprocess
import sys

SSH_FXP_READLINK = 19
# A request larger than this is not a metadata call — stop framing and relay bytes raw instead of
# buffering a pathological packet in memory.
MAX_FRAMED = 1 << 20


def rewrite(packet: bytes, real_root: bytes) -> bytes:
    """Return the packet (without its length prefix), READLINK paths moved onto the real root."""
    # type(1) + request id(4) + path length(4) + path
    if len(packet) < 9 or packet[0] != SSH_FXP_READLINK:
        return packet
    (plen,) = struct.unpack('>I', packet[5:9])
    path = packet[9 : 9 + plen]
    if len(path) != plen or not path.startswith(b'/'):
        return packet
    if path == real_root or path.startswith(real_root + b'/'):
        return packet
    path = real_root + path
    return packet[:5] + struct.pack('>I', len(path)) + path + packet[9 + plen :]


def main() -> int:
    real_root = os.environ.get('NAS_SFTP_REAL_ROOT', '/volume1').rstrip('/').encode()
    # `NAS_SHIM_LOG=/path` appends one line per READLINK rewrite and per way out — off by default.
    log_path = os.environ.get('NAS_SHIM_LOG')

    def log(msg: str) -> None:
        if log_path:
            with open(log_path, 'a') as fh:
                fh.write(msg + '\n')

    log('start argv=%r' % (sys.argv[1:],))
    child = subprocess.Popen(['ssh', *sys.argv[1:]], stdin=subprocess.PIPE)

    def stop(_sig: int, _frame: object) -> None:
        child.terminate()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    assert child.stdin is not None
    out = child.stdin
    buf = bytearray()
    raw = False
    try:
        while True:
            # Wake on sshfs data OR every 5 s to check our ssh child. If `ssh` dies (connect timeout
            # at boot, found live 2026-10-12: mount hung ~38 h, 45 tasks in D state) while we keep
            # waiting here, WE hold the last open copy of fd 1 (sshfs's reply socket, `ssh` inherited
            # the other), so sshfs never sees EOF, never reconnects and systemd never restarts it.
            # Leaving closes fd 1 -> sshfs gets EOF -> its `reconnect` / `Restart=on-failure` take over.
            ready, _, _ = select.select([0], [], [], 5.0)
            if child.poll() is not None:
                log('ssh child exited (%s), leaving so sshfs sees EOF' % (child.returncode,))
                break
            if not ready:
                continue
            try:
                chunk = os.read(0, 1 << 16)
            except BlockingIOError:
                # sshfs hands us a NON-BLOCKING socketpair, with fd 0 and fd 1 one and the same open
                # file description (so `ssh`, which inherits fd 1, shares the flag). Wait, don't die:
                # found live 2026-10-01 as "remote host has disconnected" a few seconds after INIT.
                continue
            if not chunk:
                log('stdin EOF')
                break
            if raw:
                out.write(chunk)
                out.flush()
                continue
            buf += chunk
            framed = bytearray()
            while len(buf) >= 4:
                (n,) = struct.unpack('>I', buf[:4])
                if n > MAX_FRAMED:
                    raw = True
                    break
                if len(buf) < 4 + n:
                    break
                packet = rewrite(bytes(buf[4 : 4 + n]), real_root)
                del buf[: 4 + n]
                framed += struct.pack('>I', len(packet)) + packet
            if raw:
                framed += buf
                buf.clear()
            if framed:
                out.write(framed)
                out.flush()
    except (BrokenPipeError, OSError) as exc:
        log('relay error: %r' % (exc,))
    finally:
        try:
            out.close()
        except OSError:
            pass
    code = child.wait()
    log('ssh exited %s' % (code,))
    return code


if __name__ == '__main__':
    sys.exit(main())
