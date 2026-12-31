import eza from "eza" with { source: "../../../packages/eza.tg.ts" };
import * as home from "home" with { source: "../../../packages/home" };
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return std.env(eza, home.shell("bash"), home.aliases({ ll: "eza -l" }));
}

export default env;

export function project() {
	return std.env(home.aliases({ ll: "eza -la" }));
}

export async function test() {
	const executable = await tg.build(env);
	const script = `
		[[ ! -v TG_HOME_FISH && ! -v TG_HOME_NU && ! -v TG_HOME_ZSH ]]
		mkdir listing
		touch listing/.hidden
		bash --rcfile "$TG_HOME_BASH" -ic 'll listing' > personal
		test ! -s personal
		"$1" bash --rcfile "$TG_HOME_BASH" -ic 'll listing' | grep -F .hidden
	`;
	const args = ["bash", "-ec", script, "-", await tg.build(project)];
	await tg.run({ args, executable }).sandbox();
	return true;
}
