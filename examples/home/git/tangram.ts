import delta from "delta" with { source: "../../../packages/delta.tg.ts" };
import git from "git" with { source: "../../../packages/git.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import settings from "./home/.gitconfig" with { type: "file" };

export function env() {
	const config = tg.file("[include]\n\tpath = ~/.gitconfig\n", settings);
	return std.env(git, delta, { GIT_CONFIG_GLOBAL: config });
}

export default env;

export { test } from "./test.tg.ts";
