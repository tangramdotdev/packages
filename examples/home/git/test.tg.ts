import { env } from "./tangram.ts";

export async function test() {
	const executable = await tg.build(env);
	await tg
		.run({
			executable,
			args: [
				"bash",
				"-ec",
				`
			export HOME="$(mktemp -d)/my home"
			mkdir "$HOME"
			printf '[user]\\nname = Base\\n[alias]\\nst = show\\n' > "$HOME/.gitconfig"
			test "$(git config user.name)" = Base
			test "$(git config alias.st)" = "status --short"
			test "$(git config core.pager)" = delta
			type delta
			git init -q --template= "$HOME/repo"
			git -C "$HOME/repo" config core.pager cat
			test "$(git -C "$HOME/repo" config core.pager)" = cat
			test "$(git config core.pager)" = delta
			test "$(git config --file "$HOME/.gitconfig" alias.st)" = show
			`,
			],
		})
		.sandbox();
	return true;
}
