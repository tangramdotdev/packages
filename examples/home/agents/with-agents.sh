#!/bin/sh
set -e

if [ "$#" -eq 0 ]; then
	set -- "${SHELL:-/bin/sh}"
fi

if [ -t 0 ]; then
	GPG_TTY=$(tty)
	export GPG_TTY
	(umask 077 && mkdir -p "${GNUPGHOME:-$HOME/.gnupg}")
	gpg-connect-agent --quiet updatestartuptty /bye >/dev/null
fi

# An empty agent returns 1 and is still usable.
has_agent() {
	ssh-add -l >/dev/null 2>&1 || [ "$?" -eq 1 ]
}

if [ -n "${SSH_AUTH_SOCK:-}" ] && has_agent; then
	exec "$@"
fi

if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "$XDG_RUNTIME_DIR/gcr/ssh" ]; then
	export SSH_AUTH_SOCK="$XDG_RUNTIME_DIR/gcr/ssh"
	unset SSH_AGENT_PID
	if has_agent; then
		exec "$@"
	fi
fi

exec ssh-agent -T -- "$@"
