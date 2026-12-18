import * as std from "std" with { source: "../../std" };
import * as nodejs from "nodejs" with { source: "../../nodejs.tg.ts" };
import { type Arg, type ShellArg, wrapScripts } from "../common";

export const metadata = {
	name: "autobuild-js",
	version: "0.0.0",
	tag: "autobuild-js/0.0.0",
};

export const node = nodejs.build;
export async function shell(...args: tg.Args<ShellArg>) {
	const { build } = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(std.sdk({ host: build }), nodejs.self({ host: build }));
}
export default node;

export function plain(...args: tg.Args<Arg>) {
	return wrapScripts(".js", "node", nodejs.self, ...args);
}
export type { Arg } from "../common";
