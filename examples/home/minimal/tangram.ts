import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return std.env(helix, { EDITOR: "hx" });
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	const args = ["bash", "-ec", 'test "$EDITOR" = hx && hx --version'];
	await tg.run({ executable, args }).sandbox();
	return true;
}
