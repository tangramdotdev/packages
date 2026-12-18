import * as std from "std" with { source: "../../std" };
import * as ruby from "ruby" with { source: "../../ruby" };
import { type Arg, type ShellArg, wrapScripts } from "../common";

export const metadata = {
	name: "autobuild-ruby",
	version: "0.0.0",
	tag: "autobuild-ruby/0.0.0",
};

export async function shell(...args: tg.Args<ShellArg>) {
	const { build } = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(ruby.self({ host: build }));
}

export function plain(...args: tg.Args<Arg>) {
	return wrapScripts(".rb", "ruby", ruby.self, ...args);
}

export default plain;
export type { Arg } from "../common";
