import eza from "eza" with { source: "../../../packages/eza.tg.ts" };
import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import just from "just" with { source: "../../../packages/just.tg.ts" };
import starship from "starship" with {
	source: "../../../packages/starship.tg.ts",
};
import * as std from "std" with { source: "../../../packages/std" };
import bashrc from "./home/.bashrc" with { type: "file" };
import theme from "./home/.config/starship.toml" with { type: "file" };

export function env() {
	return std.env(helix, just, eza, { ENV_NAME: "dev" });
}

// Preview the startup file and prompt without editing the host's startup files.
export async function self(...args: string[]) {
	const prompt = tg.build(starship, { proxy: false });
	await tg
		.run({
			executable: "bash",
			args: ["--rcfile", bashrc, "-i", ...args],
			env: std.env.arg(env, prompt, { STARSHIP_CONFIG: theme }),
		})
		.sandbox();
}

export default self;

export { test } from "./test.tg.ts";
