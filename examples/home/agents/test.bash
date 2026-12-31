#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
base=$(tg build --checkout --print string ./agents#env)
project=$(tg build --checkout --print string ./agents#project)

# Generate keys only on the host, after both builds have finished.
home=$(mktemp -d /tmp/agents.XXXXXXXX)
cleanup() {
	GNUPGHOME="$home/.gnupg" gpgconf --kill gpg-agent || true
	rm -rf -- "$home"
}
trap cleanup EXIT
cd "$home"
env -i HOME="$home" PATH="$PATH" GNUPGHOME="$home/.gnupg" GIT_CONFIG_NOSYSTEM=1 \
	"$base" with-agents bash -ec '
		project=$1
		if [[ -t 0 ]]; then
			test "$GPG_TTY" = "$(tty)"
			gpg-connect-agent --no-autostart "GETINFO pid" /bye
		fi

		# A stale socket falls back to the desktop socket, even for an empty agent.
		mkdir gcr
		ln -s "$SSH_AUTH_SOCK" gcr/ssh
		socket=$(XDG_RUNTIME_DIR="$HOME" SSH_AUTH_SOCK="$HOME/missing" with-agents printenv SSH_AUTH_SOCK)
		test "$socket" = "$HOME/gcr/ssh"
		test "$(with-agents printenv SSH_AUTH_SOCK)" = "$SSH_AUTH_SOCK"
		ssh-keygen -q -t ed25519 -N "" -f key
		ssh-add -q key
		with-agents ssh-add -T key.pub

		gpg --batch --pinentry-mode loopback --passphrase "" \
			--quick-gen-key "Example <test@example.org>" ed25519 sign never
		git init -q repo
		cd repo
		git config user.name Example
		git config user.email test@example.org
		git config --global commit.gpgSign false
		git config --global tag.gpgSign false
		"$project" ssh-add -T ../key.pub
		"$project" git commit --allow-empty -m "Signed commit"
		"$project" git tag -m "Signed tag" demo
		git verify-commit HEAD
		git verify-tag demo
		test "$(git config commit.gpgSign)" = false
		test "$(git config tag.gpgSign)" = false
		ssh-add -T ../key.pub
	' - "$project"
