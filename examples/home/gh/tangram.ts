import gh from "gh" with { source: "../../../packages/gh.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };

export async function env() {
	const cli = await tg.build(gh);
	const wrapped = std.wrap(tg`
		export GH_CONFIG_DIR="\${XDG_CONFIG_HOME:-$HOME/.config}/tangram/examples/gh"
		gh="${cli}/bin/gh"
		# Remember the first run so that clearing the editor later leaves it empty.
		if [[ ! -e "$GH_CONFIG_DIR/.initialized" ]]; then
			editor="$("$gh" config get editor)"
			if [[ -z "$editor" ]]; then
				"$gh" config set editor hx
			fi
			touch "$GH_CONFIG_DIR/.initialized"
		fi
		exec "$gh" "$@"
	`);
	return std.env(tg.directory({ "bin/gh": wrapped }));
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	const script = `
		root="$(mktemp -d)"
		export GH_CONFIG_DIR="$root/original"
		export XDG_CONFIG_HOME="$root/example config"
		original="$1/bin/gh"
		"$original" config set editor nano
		GH_CONFIG_DIR="$XDG_CONFIG_HOME/tangram/examples/gh" "$original" config set prompt disabled

		test "$(gh config get editor)" = hx
		test "$(gh config get prompt)" = disabled
		gh config set editor vim
		test "$(gh config get editor)" = vim
		test "$(gh config get prompt)" = disabled
		test "$("$original" config get editor)" = nano

		gh config set editor ""
		editor="$(gh config get editor)"
		test -z "$editor"

		unset XDG_CONFIG_HOME
		export HOME="$root/another home"
		GH_CONFIG_DIR="$HOME/.config/tangram/examples/gh" "$original" config set editor "nano -w"
		test "$(gh config get editor)" = "nano -w"
	`;
	const args = ["bash", "-ec", script, "-", tg.build(gh)];
	await tg.run({ executable, args }).sandbox();
	return true;
}
