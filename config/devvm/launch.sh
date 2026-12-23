#!/bin/bash
# launch.sh <run-id> <attempt> <timeout-seconds> -- command...
# Starts one attempt as a systemd unit in the VM. A second start of the same attempt does nothing.
# The unit, not the hub, enforces the time limit and kills every descendant.
set -eu
run=$1 attempt=$2 limit=$3
shift 4
dir=$HOME/run/$run/$attempt
mkdir -p "$HOME/run/$run"
mkdir "$dir" 2>/dev/null || { [ -d "$dir" ] && exit 0; exit 1; }
mkdir "$dir/notes"
cat >"$dir/stop.sh" <<STOP
#!/bin/sh
echo "\$SERVICE_RESULT \$EXIT_STATUS" >$dir/exit.tmp && mv $dir/exit.tmp $dir/exit
STOP
chmod +x "$dir/stop.sh"
sync -f "$dir"
# SHLVL=1: with 0, a bash that gets a socket as its input takes itself for a remote login and skips BASH_ENV.
# Claude Code starts its commands that way.
exec systemd-run --user --quiet --collect --unit="run-$run-$attempt" \
	-p RuntimeMaxSec="$limit" -p TimeoutStopSec=3 -p KillMode=control-group \
	-p WorkingDirectory="$HOME/work" -p ExecStopPost="$dir/stop.sh" \
	-p StandardOutput="append:$dir/out" -p StandardError="append:$dir/err" \
	-- /bin/bash -lc 'PATH=/opt/agent-hub/agents:$PATH exec "$@"' agent \
	env SHLVL=1 AGENT_HUB_NOTES="$dir/notes" BASH_ENV=/opt/agent-hub/note.sh "$@"
