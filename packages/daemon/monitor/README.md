# LowScramble central monitor

One always-on host (ByHoster; homeserver as standby) watches every machine and is the **only** thing that
sends mail. Machines (Workstation Windows, Workstation Linux, homeserver, cloudserver, and the NAS via whichever
daemon backs it up) push a small heartbeat once a minute; the monitor mails when a machine

- is logged out of Scramble (with the exact steps to sign in again),
- has a dead bridge, a failed backup, or a restore point older than 36 h,
- **stops reporting** (off, asleep, crashed, off the tailnet) — the case a machine can never report itself.

Why a separate instance: a laptop mailing about itself is the alert that never arrives when it matters.

## Pieces

| Where | What |
|---|---|
| every machine | `<configRoot>/heartbeat.json` — see `heartbeat.json.example`. Absent file = no reporting. |
| monitor host | `monitor.json` + `resend.key` + `lowscramble-monitor.service` |
| standby host | the same service with `monitor-standby.json.example` as its `monitor.json` |

## Set up the primary (ByHoster)

1. Tailscale up on the host. Build: `npm ci && npm run build` in the checkout (e.g. `/opt/LowScramble`).
2. Generate one token per machine — never reuse one, never put one in chat or git:
   ```bash
   openssl rand -hex 32
   ```
3. Create `/etc/lowscramble-monitor/monitor.json` (copy `monitor.json.example`; `chmod 600`, root-owned) and
   `/etc/lowscramble-monitor/resend.key` (one line, the Resend key with sending access; `chmod 600`).
   `alert.from` must be on a domain verified in Resend (`lowapp.space` is).
4. Install the unit and start it:
   ```bash
   sudo cp packages/daemon/monitor/lowscramble-monitor.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now lowscramble-monitor
   journalctl -u lowscramble-monitor -f
   ```
   It binds the host's Tailscale IPv4 on port 47434 (`"listen": "tailscale"`); first mail is the
   one-time "the central monitor is on".
5. Check from any tailnet machine: `curl http://<tailnet-ip>:47434/healthz` → `{"ok":true}`.

## Point each machine at it

Put that machine's own token in its `heartbeat.json` (config root: Windows `%APPDATA%\scramblesync`,
Linux `~/.config/scramblesync`), then restart the daemon (tray → Restart daemon). The daemon log says
`central monitoring is on`. Several targets = primary + standby; each target needs the token that
monitor knows for this machine.

`offlineAfterHours` is per machine: homeserver/servers 2, a laptop that is often off 72.

## Optional: hand non-urgent alerts to a notification hub

By default every alert is its own mail. If you run a notification hub that digests alerts (Telegram at
once, one summary mail every few hours), add one block to `monitor.json`:

```json
"notify": { "token": "<64 hex chars: openssl rand -hex 32 — not a machine's token>" }
```

Then the monitor keeps an append-only alert log (`notify-events.jsonl` in its state directory) and serves it
on its existing port: `GET /v1/alerts?offset=N` with `Authorization: Bearer <notify.token>`. The answer is the
events after byte `N` as NDJSON (`id, ts, host, source, subject, body, severity, state, key, …`) and a final
`{"_next_offset": M}` line; the hub remembers `M` and asks again. Only that token opens it — a machine's
heartbeat token does not, and the notify token is not accepted for heartbeats.

What changes: **warn alerts** (failed backup, old restore point, dead bridge, stalled seed) and **every
"resolved"** are logged *instead of* mailed. **Urgent alerts** — a machine that stopped reporting, or is logged
out — are still mailed at once by the monitor itself (they must arrive even when the hub's host is down) and are
*also* logged, so the hub's Telegram and daily summary know about them. Nothing else changes; without the block
the monitor behaves exactly as before.

The log only counts as a delivery channel while somebody reads it. If the log cannot be written, or **no
authorised pull has come in the last 30 minutes (or none since the monitor started)** — hub host down, wrong
token — alerts are mailed the old way instead of piling up unread. What the hub opened, the hub closes: a
"resolved" for an alert the hub accepted goes to the hub (retried until it takes it), not by mail. Remove the
`notify` block and everything is mailed again.

On a standby, give it its own `notify.token` and let the hub pull both monitors: the standby logs only while it
is alerting.

## Standby on a reference Linux install

Same unit, `monitor-standby.json.example` as `monitor.json` (`primaryUrl` = the primary's tailnet URL). It
stays silent while the primary answers `/healthz`, and after `takeoverMinutes` mails
"the primary monitor is not answering — standby is alerting", then carries the alerts until the primary is back.

A standby that holds the same tokens as the primary can impersonate every machine to it: give the standby
its **own** token per machine (list both targets in each machine's `heartbeat.json`) and, where you can, its
own host. A daemon whose `scramble-cli status` keeps failing sends `loggedIn: unknown`; while its bridge is
idle or starting (nothing else proves the session works) that becomes a "cannot tell whether it is signed in"
warn after 2 h. A bridge that signs out on its own (`SessionKeyNotValid`) is "logged out" (urgent) even while
the CLI still reads the local session file as signed in.

## Trust model (short)

Listener: loopback or a 100.64.0.0/10 address only, never a wildcard. A machine proves who it is with its
own bearer token (64 hex chars); the monitor names it by the token, not by the payload. Bodies ≤ 256 KiB, rebuilt field by
field, one accepted beat per machine per 5 s. `/healthz` answers `ok` and nothing else. The Resend key lives
only here — no machine holds one.
