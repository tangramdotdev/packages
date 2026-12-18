import * as std from "std" with { source: "../../std" };
import * as python from "python" with { source: "../../python" };
import * as uv from "uv" with { source: "../../uv" };
import { arg, type Arg, type ShellArg, wrapScripts } from "../common";

export const metadata = {
	name: "autobuild-python",
	version: "0.0.0",
	tag: "autobuild-python/0.0.0",
};

export async function build(...args: tg.Args<Arg>) {
	const resolved = await arg(...args);
	const requirements = await resolved.source.tryGet("requirements.txt");
	return python.build(
		resolved,
		requirements instanceof tg.File ? { python: { requirements } } : {},
	);
}

export default build;
export const pyproject = build;
export async function shell(...args: tg.Args<ShellArg>) {
	const { build } = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(python.self({ host: build }));
}
export const uvProject = uv.build;
export async function uvShell(...args: tg.Args<ShellArg>) {
	const { build } = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(
		std.sdk({ host: build }),
		uv.self({ host: build }),
		python.self({ host: build }),
	);
}

export function plain(...args: tg.Args<Arg>) {
	return wrapScripts(".py", "python3", python.self, ...args);
}
export type { Arg } from "../common";
