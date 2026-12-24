import config from "./home/.config/tealdeer/config.toml" with { type: "file" };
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
				root=$(mktemp -d)
				export HOME="$root/home"
				export XDG_CACHE_HOME="$root/cache"
				export XDG_DATA_HOME="$root/data"
				tldr --show-paths | grep -F "$1 (command line argument)"
				tldr --show-paths | grep -F "$XDG_CACHE_HOME/tealdeer"

				EDITOR=touch tldr --edit-page demo
				page="$XDG_DATA_HOME/tealdeer/pages/demo.page.md"
				test -f "$page"
				printf '# demo\\n\\n> My local page.\\n' > "$page"
				tldr --render "$page" | grep -F 'My local page.'
				`,
				"bash",
				config,
			],
		})
		.sandbox();
	return true;
}
