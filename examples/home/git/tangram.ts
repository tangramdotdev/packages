import git from "git" with { source: "../../../packages/git.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import config from "./gitconfig" with { type: "file" };

export function env() {
	return std.env(git({ config }));
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	const project = await std.env(
		git({
			config: tg.file(
				config,
				"\n[user]\n\tname = Work\n[alias]\n\tlg = log --oneline\n",
			),
		}),
	);
	const home = tg.directory({
		".config/git/config": tg.file("[alias]\n\tbr = branch\n"),
		".gitconfig": tg.file(
			"[user]\n\tname = Personal\n[alias]\n\tst = status\n",
		),
		"other config": tg.file("[user]\n\tname = Other\n"),
	});
	const script = `
		test "$HOME" = "$1"
		test "$(git config user.name)" = Personal
		test "$(git config alias.st)" = "status --short"
		test "$(git config alias.br)" = branch
		test "$(GIT_CONFIG_GLOBAL="$1/other config" git config user.name)" = Other
		test -z "$(GIT_CONFIG_GLOBAL=/dev/null git config alias.st)"
		test "$(git config --global --includes alias.st)" = "status --short"
		test "$("$2" git config user.name)" = Work
		test "$("$2" git config alias.st)" = "status --short"
		test "$("$2" git config alias.lg)" = "log --oneline"
		test "$(git config user.name)" = Personal
		test -z "$GIT_CONFIG_GLOBAL"
		git init -q
		git config --local user.name Repository
		test "$("$2" git config user.name)" = Repository
		test "$("$2" git -c user.name=Command config user.name)" = Command
	`;
	const args = ["bash", "-ec", script, "-", home, project];
	await tg.run({ executable, args }).env({ HOME: home }).sandbox();
	return true;
}
