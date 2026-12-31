import gh from "gh" with { source: "../../../packages/gh.tg.ts" };
import git from "git" with { source: "../../../packages/git.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import config from "./gitconfig" with { type: "file" };

export function env() {
	return std.env(gh, git({ config }), { GH_PAGER: "cat" });
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	const home = tg.directory({
		".config/gh/config.yml": tg.file(
			"version: 1\naliases:\n  co: pr checkout\n",
		),
		".config/gh/hosts.yml": tg.file(
			"github.com:\n  user: example\n  oauth_token: fixture\n",
		),
		".git-credentials": tg.file(
			"https://example:personal@example.org\nhttps://example:personal@github.com\n",
		),
		".gitconfig": tg.file("[credential]\n\thelper = store\n"),
	});
	const script = `
		fill() {
			printf 'url=https://%s\\n\\n' "$1" | git credential fill
		}
		check() {
			fill "$1" | grep -Fxq "password=$2"
		}
		test "$GH_PAGER" = cat
		gh alias list | grep -Fq 'pr checkout'
		check example.org personal
		if GH_CONFIG_DIR="$PWD/empty" fill github.com >/dev/null 2>&1; then exit 1; fi
		check github.com fixture
		GH_TOKEN=temporary check github.com temporary
		GIT_CONFIG_GLOBAL="$HOME/.gitconfig" check github.com personal

		git init -q --template= project
		(
			cd project
			git config credential.https://github.com.helper ""
			git config --add credential.https://github.com.helper 'store --file=project-login'
			echo https://example:project@github.com > project-login
			check github.com project
			check example.org personal
		)
		check github.com fixture
	`;
	const args = ["sh", "-ec", script];
	await tg
		.run({ executable, args })
		.env({ GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", HOME: home })
		.sandbox();
	return true;
}
