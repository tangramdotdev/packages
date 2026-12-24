import rust from "rust" with { source: "../../../packages/rust" };
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return std.env(rust);
}

export default env;

export { test } from "./test.tg.ts";
