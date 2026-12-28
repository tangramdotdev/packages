import git from "git" with { source: "../../../packages/git.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import settings from "./gitconfig" with { type: "file" };

export function env() {
	return std.env(
		// Install the Git commands as symlinks so Tangram checks in the executable once.
		tg.build(git, { env: { INSTALL_SYMLINKS: "YesPlease" } }),
		{
			GIT_CONFIG_GLOBAL: tg.file(
				"[include]\n\tpath = ~/.gitconfig\n",
				settings,
			),
		},
	);
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	const script = `
		export HOME="$(mktemp -d)"
		git config --file "$HOME/.gitconfig" user.name Base
		test "$(git config user.name)" = Base
		test "$(git config alias.st)" = "status --short"
	`;
	await tg.run({ executable, args: ["bash", "-ec", script] }).sandbox();
	return true;
}
