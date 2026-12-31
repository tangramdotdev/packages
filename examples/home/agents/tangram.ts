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
		[[ ! -v SSH_AUTH_SOCK && ! -v SSH_AGENT_PID && ! -v GPG_TTY ]]
		test "$("$1" git config gpg.format)" = openpgp
		test "$("$1" git config commit.gpgSign)" = true
		test "$("$1" git config tag.gpgSign)" = true
	`;
	const args = ["bash", "-ec", script, "-", await tg.build(project)];
	await tg.run({ args, executable }).sandbox();
	return true;
}
