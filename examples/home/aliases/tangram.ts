import eza from "eza" with { source: "../../../packages/eza.tg.ts" };
import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as home from "home" with { source: "../../../packages/home" };
import just from "just" with { source: "../../../packages/just.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return std.env(
		helix,
		just,
		eza,
		home.aliases({
			e: "hx",
			j: "just",
			tree: "eza -T",
		}),
		{ EDITOR: "hx", VISUAL: "hx" },
	);
}

export default env;

export { test } from "./test.tg.ts";
