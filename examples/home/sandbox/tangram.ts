import * as std from "std" with { source: "../../../packages/std" };
import files from "./home" with { type: "directory" };

export async function self(...args: string[]) {
	const home = `${await tg.host.mkdtemp()}/home`;
	await tg.checkout({ nodes: [files.id], path: home, lock: null });

	const [executable = "bash", ...rest] = args;
	await tg
		.exec({ executable, args: args.length ? rest : ["-i"], cwd: home })
		.env(std.env.arg(), {
			HOME: home,
			PATH: tg.Mutation.prefix(`${home}/.local/bin`, ":"),
		});
}

export default self;

export { test } from "./test.tg.ts";
