#!/bin/sh
# Launcher for the LowScramble daemon under systemd.
#
# Why this exists at all: a systemd **user** manager does not run a login shell, so its PATH is the
# stock `/usr/local/bin:/usr/bin:/bin` — it never sees anything nvm (or fnm, or volta) puts on the
# interactive PATH. On a machine using nvm, that means both `node` AND `scramble-cli` (an npm
# global installed under the nvm-managed node) are invisible to `ExecStart=/usr/bin/env node …`,
# and the unit fails with a bare 203/EXEC. Verified on such a host: `systemctl --user
# show-environment` reports PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:…
# and nothing else.
#
# So: resolve node explicitly, then put its bin directory on PATH before exec'ing the daemon, so
# the tools installed alongside it (`scramble-cli`) resolve too.
#
# Resolution order:
#   1. $SCRAMBLESYNC_NODE            — explicit override, always wins
#   2. $NVM_DIR/alias/default        — the version `nvm alias default` points at
#   3. `command -v node`             — a system/distro node already on PATH
#   4. the newest node under $NVM_DIR/versions/node, then the usual absolute locations
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
entry="$here/../dist/index.js"

if [ ! -f "$entry" ]; then
  echo "scramblesync: $entry is missing — run 'npm run build' in the repo first" >&2
  exit 1
fi

nvm_dir=${NVM_DIR:-$HOME/.nvm}

newest_nvm_node() {
  # `sort -V` over the full paths orders v9 before v10 correctly; the last line is the newest.
  for candidate in "$nvm_dir"/versions/node/*/bin/node; do
    [ -x "$candidate" ] && printf '%s\n' "$candidate"
  done | sort -V | tail -1
}

resolve_node() {
  if [ -n "${SCRAMBLESYNC_NODE:-}" ] && [ -x "${SCRAMBLESYNC_NODE}" ]; then
    printf '%s\n' "$SCRAMBLESYNC_NODE"
    return 0
  fi

  if [ -r "$nvm_dir/alias/default" ]; then
    # The alias may hold a concrete version (`v24.18.0`, `24.18.0`) or a moving target
    # (`lts/*`, `node`) — only the concrete forms are resolvable without running nvm itself.
    alias_value=$(cat "$nvm_dir/alias/default")
    for candidate in \
      "$nvm_dir/versions/node/$alias_value/bin/node" \
      "$nvm_dir/versions/node/v$alias_value/bin/node"; do
      if [ -x "$candidate" ]; then
        printf '%s\n' "$candidate"
        return 0
      fi
    done
  fi

  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi

  candidate=$(newest_nvm_node)
  if [ -n "$candidate" ]; then
    printf '%s\n' "$candidate"
    return 0
  fi

  for candidate in /usr/local/bin/node /usr/bin/node /opt/homebrew/bin/node /snap/bin/node; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  return 1
}

node_bin=$(resolve_node || true)
if [ -z "$node_bin" ]; then
  echo "scramblesync: no node binary found. Set SCRAMBLESYNC_NODE=/path/to/node in the unit." >&2
  exit 1
fi

node_dir=$(dirname -- "$node_bin")
case ":$PATH:" in
  *":$node_dir:"*) ;;
  *) PATH="$node_dir:$PATH" ;;
esac
export PATH

exec "$node_bin" "$entry" "$@"
