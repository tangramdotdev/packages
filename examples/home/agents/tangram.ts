import git from "git" with { source: "../../../packages/git.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import config from "./gitconfig" with { type: "file" };
import launcher from "./with-agents.sh" with { type: "file" };

export function env() {
	return std.env(tg.directory({ "bin/with-agents": launcher }));
}

export default env;

export function project() {
	return std.env(git({ config }));
}

export async function test() {
	const executable = await tg.build(env);
	const script = `
		command -v with-agents
		test -z "\${SSH_AUTH_SOCK+x}\${SSH_AGENT_PID+x}\${GPG_TTY+x}"
		test "$("$1" git config gpg.format)" = openpgp
		test "$("$1" git config commit.gpgSign)" = true
		test "$("$1" git config tag.gpgSign)" = true
	`;
	const args = ["sh", "-ec", script, "-", await tg.build(project)];
	await tg.run({ args, executable }).sandbox();
	return true;
}

/** Run on the host with disposable keys and no inherited agents. */
export async function testSigning() {
	const [base, signing] = await Promise.all([tg.build(env), tg.build(project)]);
	const script = `
		trap 'gpgconf --kill all; gpgconf --remove-socketdir 2>/dev/null' EXIT
		if [ -t 0 ]; then
			test "$GPG_TTY" = "$(tty)"
			gpg-connect-agent --no-autostart "GETINFO pid" /bye
		fi

		mkdir -p -m 700 "$GNUPGHOME" gcr
		ln -s "$SSH_AUTH_SOCK" gcr/ssh
		socket=$(XDG_RUNTIME_DIR="$HOME" SSH_AUTH_SOCK="$HOME/missing" with-agents printenv SSH_AUTH_SOCK)
		test "$socket" = "$HOME/gcr/ssh"
		test "$(with-agents printenv SSH_AUTH_SOCK)" = "$SSH_AUTH_SOCK"
		ssh-keygen -q -t ed25519 -N "" -f key
		ssh-add -q key
		with-agents ssh-add -T key.pub

		gpg --batch --pinentry-mode loopback --passphrase "" \\
			--quick-gen-key "Example <test@example.org>" ed25519 sign never
		git init -q --template=
		git config user.name Example
		git config user.email test@example.org
		git config --global commit.gpgSign false
		git config --global tag.gpgSign false
		"$1" ssh-add -T key.pub
		"$1" git commit --allow-empty -m "Signed commit"
		"$1" git tag -m "Signed tag" demo
		git verify-commit HEAD
		git verify-tag demo
		test "$(git config commit.gpgSign)" = false
		test "$(git config tag.gpgSign)" = false
		ssh-add -T key.pub
	`;
	const home = await tg.host.mkdtemp();
	try {
		await tg.run(
			{ env: null },
			{
				executable: base,
				args: ["with-agents", "sh", "-ec", script, "-", signing],
				cwd: home,
				env: {
					GIT_CONFIG_NOSYSTEM: "1",
					// GnuPG can use the login agent for $HOME/.gnupg even in a temporary home.
					GNUPGHOME: `${home}/gnupg`,
					HOME: home,
					PATH: tg.process.env.PATH ?? "/usr/bin:/bin",
				},
			},
		);
	} finally {
		await tg.host.remove(home);
	}
}
