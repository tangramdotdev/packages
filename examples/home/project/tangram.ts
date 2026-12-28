import just from "just" with { source: "../../../packages/just.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return std.env(just, { BUILD_MODE: tg.Mutation.setIfUnset("debug") });
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	const args = [
		"bash",
		"-ec",
		'just --version && test "$BUILD_MODE" = "$1"',
		"-",
	];
	await tg.run({ executable, args: [...args, "debug"] }).sandbox();
	await tg
		.run({ executable, args: [...args, "release"] })
		.env({ BUILD_MODE: "release" })
		.sandbox();
	return true;
}
