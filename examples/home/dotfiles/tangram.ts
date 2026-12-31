import bat from "bat" with { source: "../../../packages/bat.tg.ts" };
import eza from "eza" with { source: "../../../packages/eza.tg.ts" };
import gh from "gh" with { source: "../../../packages/gh.tg.ts" };
import git from "git" with { source: "../../../packages/git.tg.ts" };
import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import { aliases, shell } from "home" with { source: "../../../packages/home" };
import starship from "starship" with {
	source: "../../../packages/starship.tg.ts",
};
import * as std from "std" with { source: "../../../packages/std" };
import gitConfig from "./gitconfig" with { type: "file" };
import starshipConfig from "./starship.toml" with { type: "file" };

function helixConfig(lineNumbers: "relative" | "absolute") {
	return tg.file`
		[editor]
		line-number = "${lineNumbers}"
	`;
}

export function env() {
	const editor = "hx";
	return std.env(
		eza,
		shell("bash"),
		aliases({ ll: "eza -l" }),
		bat({ config: "--style=numbers\n--paging=never\n" }),
		gh({
			config: {
				"config.yml": tg.file`
					version: 1
					editor: ${editor}
					prompt: disabled
				`,
			},
		}),
		git({ config: gitConfig }),
		helix({ config: helixConfig("relative") }),
		starship({ config: starshipConfig }),
		{ EDITOR: editor, ENV_NAME: "personal" },
	);
}

export default env;

export function project() {
	return std.env(
		aliases({ ll: "eza -la" }),
		git({ config: tg.file(gitConfig, "\n[alias]\n\tst = status\n") }),
		helix({ config: helixConfig("absolute") }),
		{ ENV_NAME: "project" },
	);
}

export async function test() {
	const executable = await tg.build(env);
	const home = tg.directory({
		".gitconfig": tg.file("[user]\n\tname = Base\n[alias]\n\tst = status\n"),
	});
	const script = `
		test "$HOME" = "$1"
		test "$EDITOR" = hx
		test "$(git config user.name)" = Base
		test "$(git config alias.st)" = "status --short"
		test "$(git config --file "$HOME/.gitconfig" alias.st)" = status
		hx --health | grep -F "Config file: $2"
		test "$(gh config get editor)" = hx
		echo hello | bat --color=never --decorations=always - | grep -E '^ +1 hello$'
		echo --style=plain > bat.conf
		test "$(echo hello | BAT_CONFIG_PATH="$PWD/bat.conf" bat --color=never --decorations=always -)" = hello
		test -z "$BAT_CONFIG_PATH$GH_CONFIG_DIR$GIT_CONFIG_GLOBAL$STARSHIP_CONFIG$STARSHIP_CACHE"
		export STARSHIP_CACHE="$PWD/starship-cache"
		starship prompt | grep -F personal
		printf '%s\\n' 'add_newline = false' 'format = "custom"' > starship.toml
		test "$(STARSHIP_CONFIG="$PWD/starship.toml" starship prompt)" = custom
		"$3" starship prompt | grep -F project
		test "$("$3" git config alias.st)" = status
		test "$("$3" git config alias.lg)" = "log --oneline"
		test "$("$3" git config user.name)" = Base
		"$3" hx --health | grep -F "Config file: $4"
		test "$(git config alias.st)" = "status --short"
		hx --health | grep -F "Config file: $2"
	`;
	const args = [
		"bash",
		"-ec",
		script,
		"-",
		home,
		helixConfig("relative"),
		tg.build(project),
		helixConfig("absolute"),
	];
	await tg.run({ executable, args }).env({ HOME: home }).sandbox();
	return true;
}
