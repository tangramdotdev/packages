import just from "just" with { source: "../../../packages/just.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return std.env(just, {
		ENV_NAME: "project",
		BUILD_MODE: tg.Mutation.setIfUnset("debug"),
	});
}

export default env;

export { test } from "./test.tg.ts";
