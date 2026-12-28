import jq from "jq" with { source: "../../../packages/jq.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import functions from "./.jq" with { type: "file" };

export async function env() {
	const executable = await tg
		.build(jq)
		.then((directory) => directory.get("bin/jq"))
		.then(tg.File.expect);
	const home = tg.directory({ ".jq": functions });
	const wrapped = std.wrap(executable, { env: { HOME: home } });
	return std.env(tg.directory({ "bin/jq": wrapped }));
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	const original = tg.directory({ ".jq": tg.file("def triple: . * 3;") });
	const script = `
		test "$HOME" = "$1"
		test "$(jq -n '21 | twice')" = 42
		test "$(printenv HOME)" = "$1"
		test "$("$2/bin/jq" -n '21 | triple')" = 63
	`;
	const args = ["bash", "-ec", script, "-", original, tg.build(jq)];
	await tg.run({ executable, args }).env({ HOME: original }).sandbox();
	return true;
}
