set -eu

config="$1"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp" STARSHIP_CACHE="$tmp/cache" STARSHIP_SHELL=sh

# Run the real Starship module against a predictable server.
printf '#!%s\n' "$(command -v sh)" > "$tmp/tg"
cat >> "$tmp/tg" <<'EOF'
[ "$*" = '--no-start --quiet health --fields processes --json' ] || exit 1
case "$HEALTH" in
    stopped) exit 1 ;;
    slow) sleep 2; HEALTH="$BUSY" ;;
esac
printf '%s\n' "$HEALTH"
EOF
chmod +x "$tmp/tg"
export PATH="$tmp:$PATH"
export BUSY='{"processes":{"started":7,"capacity":{"total":{"sandboxes":14},"available":{"sandboxes":11}}}}'

# Give the simulated server time to respond on a busy machine, except when checking the module's own time limit.
export STARSHIP_CONFIG="$tmp/patient.toml"
{ echo 'command_timeout = 30000'; cat "$config"; } > "$tmp/limited.toml"
sed 's/ 0\.05s / 20s /' "$tmp/limited.toml" > "$tmp/patient.toml"

check() {
    actual=$(HEALTH="$1" starship module custom.tangram | sed "s/$(printf '\033')\\[[0-9;]*m//g;s/ *$//")
    if [ "$actual" != "$2" ]; then
        printf 'Expected "%s" but got "%s".\n' "$2" "$actual" >&2
        exit 1
    fi
}

# The module should show the slots in use while processes are running.
check "$BUSY" 'tg 3/14'
check '{"processes":{"started":20,"capacity":{"total":{"sandboxes":14},"available":{"sandboxes":0}}}}' 'tg 14/14'

# The module should disappear when the server is idle or does not report its processes.
check '{"processes":{"started":0,"capacity":{"total":{"sandboxes":14},"available":{"sandboxes":14}}}}' ''
check '{}' ''
check stopped ''
check malformed ''

# The module should give up on a slow server.
check slow 'tg 3/14'
STARSHIP_CONFIG="$tmp/limited.toml" check slow ''

# The module should disappear when the required tools are missing.
starship=$(command -v starship)
mkdir "$tmp/empty"
ln -s "$(command -v sh)" "$tmp/empty/sh"
[ -z "$(PATH="$tmp/empty" "$starship" module custom.tangram)" ]
