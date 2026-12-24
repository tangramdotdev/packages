import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return std.env(helix, { EDITOR: "hx" });
}

export default env;

export { test } from "./test.tg.ts";
