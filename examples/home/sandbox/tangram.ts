import gh from "gh" with { source: "../../../packages/gh.tg.ts" };
import jq from "jq" with { source: "../../../packages/jq.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import files from "./home" with { type: "directory" };

export async function self(command = "bash", ...args: string[]) {
	const script = `
		home="$(mktemp -d)"
		cp -R "$1/." "$home/"
		chmod -R u+w "$home"
		shift
		cd "$home"
		export HOME="$home"
		exec "$@"
	`;
	await tg
		.run({
			executable: "bash",
			args: ["-ec", script, "-", files, command, ...args],
			env: std.env.arg(gh, jq),
		})
		.sandbox();
}

export default self;

export async function test() {
	const check = `
		test "$PWD" = "$HOME"
		test "$(jq -nr '$ENV.HOME')" = "$HOME"
		test "$(jq -n '21 | twice')" = 42
		test "$(gh config get editor)" = hx
		test "$(gh config get prompt)" = disabled
	`;
	const edit = `
		gh config set editor vim
		test "$(gh config get editor)" = vim
		test "$(gh config get prompt)" = disabled
		echo 'def triple: . * 3;' >> "$HOME/.jq"
		test "$(jq -n '21 | triple')" = 63
		test "$1" = "two words"
	`;
	await self("bash", "-ec", check + edit, "-", "two words");

	// A second sandbox starts from the original files.
	await self("bash", "-ec", check);
	return true;
}
