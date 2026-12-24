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
				test "$EDITOR" = hx
				export XDG_CONFIG_HOME="$(mktemp -d)"
				mkdir -p "$XDG_CONFIG_HOME/helix"
				touch "$XDG_CONFIG_HOME/helix/languages.toml"
				health=$(hx --health)
				echo "$health" | grep -F "Language file: $XDG_CONFIG_HOME/helix/languages.toml"
				config=$(echo "$health" | sed -n 's/^Config file: //p')
				grep -q 'line-number = "relative"' "$config"
				`,
			],
		})
		.sandbox();
	return true;
}
