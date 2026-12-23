# Sourced through BASH_ENV by every command the agent starts with `bash -c`. It keeps the text of a command
# while that command runs, so that after a crash the hub can tell the agent what was interrupted.
if [ -n "${BASH_EXECUTION_STRING-}" ] && [ -n "${AGENT_HUB_NOTES-}" ]; then
	for agent_hub_note in "$AGENT_HUB_NOTES"/*; do
		[ -e "/proc/${agent_hub_note##*/}" ] || rm -f "$agent_hub_note"
	done
	agent_hub_note=$AGENT_HUB_NOTES/$$
	unset AGENT_HUB_NOTES
	printf '%s' "$BASH_EXECUTION_STRING" >"$agent_hub_note" && sync "$agent_hub_note"
	# Above 128 a signal ended the last program. When a whole attempt is killed, that can happen a moment
	# before this shell dies, and the note must survive it.
	trap '[ $? -gt 128 ] || rm -f "$agent_hub_note"' EXIT
fi
