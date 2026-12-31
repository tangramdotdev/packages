import gh from "gh" with { source: "../../../packages/gh.tg.ts" };
import git from "git" with { source: "../../../packages/git.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import config from "./gitconfig" with { type: "file" };
import script from "./test.bash" with { type: "file" };

export function env() {
	return std.env(gh, git({ config }), { GH_PAGER: "cat" });
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	await tg.run({ executable, args: ["bash", script] }).sandbox();
	return true;
}
