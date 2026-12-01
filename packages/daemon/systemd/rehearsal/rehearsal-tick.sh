#!/usr/bin/env bash
# One scheduler tick (run by scramblesync-rehearsal.timer every 15 min).
#
# Does AT MOST ONE rehearsal, and only when this machine is genuinely idle: the Scramble bridge is a
# single CPU core shared by this machine's own backup and by anything we download, so a rehearsal that
# starts while the backup is running (or about to) would slow the backup down. "Idle" therefore means:
# every local machine backup is either parked behind the upload allowance, or not due on its daily
# schedule, for at least as long as the rehearsal needs — or disabled / in an error hold — and the
# load average is low. Anything else: exit 0,
# try again at the next tick.
#
# Machines are configured by ~/.config/scramblesync/rehearsal.d/<name>.conf (see README.md).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CFG="${REHEARSAL_CONFIG_DIR:-$HOME/.config/scramblesync/rehearsal.d}"
OUT="${REHEARSAL_RESULTS_DIR:-$HOME/.config/scramblesync/rehearsals}"
CLI="${LOWSCRAMBLE_CLI:-$HOME/git/LowScramble/packages/cli/dist/index.js}"
MAX_LOAD="${REHEARSAL_MAX_LOAD:-3.0}"
mkdir -p "$OUT"
exec 9>"$OUT/.lock"; flock -n 9 || { echo "another rehearsal is running"; exit 0; }
shopt -s nullglob
confs=("$CFG"/*.conf)
[ "${#confs[@]}" -gt 0 ] || { echo "no machines configured in $CFG"; exit 0; }

STATUS="$(node "$CLI" status --json 2>/dev/null)" || { echo "daemon not answering; skipping"; exit 0; }

# --- pick the machine whose last rehearsal is oldest AND older than its MIN_AGE_HOURS, then gate on idleness
CHOICE="$(python3 - "$OUT" "$STATUS" "${confs[@]}" <<'PY'
import sys, json, os, time, re, shlex
out, status, *confs = sys.argv[1:]
st = json.loads(status); st = st.get("result", st.get("data", st))
load = float(open("/proc/loadavg").read().split()[0]); max_load = float(os.environ.get("REHEARSAL_MAX_LOAD", "3.0"))
now = time.time()
state_path = os.path.join(out, "state.json")
state = json.load(open(state_path)) if os.path.exists(state_path) else {}
def conf(path):
    d = {}
    for line in open(path):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1); d[k.strip()] = shlex.split(v)[0] if v.strip() else ""
    return d
cands = []
for p in confs:
    c = conf(p); name = os.path.basename(p)[:-5]
    last = state.get(name, {}).get("last", 0)
    if now - last >= float(c.get("MIN_AGE_HOURS", "20")) * 3600:
        cands.append((last, name, c))
if not cands:
    print("SKIP nothing due"); sys.exit()
cands.sort(key=lambda t: t[0])
last, name, c = cands[0]
need_min = float(c.get("NEED_MINUTES", "150" if c.get("TIER") == "boot" else "40"))
# local machines' own backups must be parked long enough
for m in st.get("machineBackups", []):
    if not m.get("enabled", True): continue
    if m.get("progress"): print("SKIP a local machine backup is running (%s)" % m["displayName"]); sys.exit()
    h = m.get("hold") or {}
    if h.get("kind") == "waiting-for-quota" and h.get("until"):
        left = (h["until"] / 1000 - now) / 60
        if left < need_min: print("SKIP %s resumes in %d min, rehearsal of %s needs %d" % (m["displayName"], left, name, need_min)); sys.exit()
    elif h.get("kind") in ("error", "paused", "quota-unreadable"): continue
    else:
        # No hold is the NORMAL state of a machine whose backup is up to date: it is simply waiting
        # for its next daily run. Reading that as "about to start" skipped every tick for as long as
        # the backups were healthy, so a rehearsal only ever ran on a machine that was behind.
        # `nextRunAt` (epoch ms) is the daemon's own schedule; absent = it could start any moment.
        nxt = m.get("nextRunAt")
        left = (nxt / 1000 - now) / 60 if nxt else 0
        if left < need_min: print("SKIP %s is due to back up in %d min, rehearsal of %s needs %d" % (m["displayName"], left, name, need_min)); sys.exit()
if load > max_load: print("SKIP load average %.1f > %.1f" % (load, max_load)); sys.exit()
print("RUN %s" % name)
PY
)"
echo "$CHOICE"
case "$CHOICE" in RUN\ *) NAME="${CHOICE#RUN }";; *) exit 0;; esac

set -a; . "$CFG/$NAME.conf"; set +a
START=$(date +%s); RC=0; DETAIL=""
if [ "${TIER:-sample}" = "boot" ]; then
  "$HERE/rehearse-boot.sh" "$NAME" || RC=$?
else
  # rotate the slice of the repository that is read, so N runs cover all of it
  K=$(python3 - "$OUT" "$NAME" "${SUBSET_OF:-50}" <<'PY'
import sys, json, os
out, name, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
p = os.path.join(out, "state.json"); s = json.load(open(p)) if os.path.exists(p) else {}
print(s.get(name, {}).get("slice", 0) % n + 1)
PY
)
  SAMPLES=(); for sp in ${SAMPLES_LIST:-/etc}; do SAMPLES+=(--sample "$sp"); done
  node "$CLI" verify "$NAME" --repo "$REPO" --passphrase-file "$PASSFILE" --subset "$K/${SUBSET_OF:-50}" "${SAMPLES[@]}" --tmp "${SCRATCH:-/mnt/ssd}" --json > "$OUT/$NAME.last.log" 2>&1 || RC=$?
  DETAIL="slice $K/${SUBSET_OF:-50}"
fi
END=$(date +%s)
python3 - "$OUT" "$NAME" "$RC" "$START" "$END" "$DETAIL" "${TIER:-sample}" <<'PY'
import sys, json, os, time
out, name, rc, start, end, detail, tier = sys.argv[1:]
p = os.path.join(out, "state.json"); s = json.load(open(p)) if os.path.exists(p) else {}
e = s.setdefault(name, {}); e["last"] = int(end); e["ok"] = rc == "0"; e["slice"] = e.get("slice", 0) + (1 if tier != "boot" else 0)
json.dump(s, open(p, "w"), indent=1)
rec = {"machine": name, "tier": tier, "ok": rc == "0", "exit": int(rc), "startedAt": int(start), "seconds": int(end) - int(start), "detail": detail}
open(os.path.join(out, "results.ndjson"), "a").write(json.dumps(rec) + "\n")
print("RESULT", json.dumps(rec))
PY
exit 0
