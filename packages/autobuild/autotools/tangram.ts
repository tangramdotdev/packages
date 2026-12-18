import * as std from "std" with { source: "../../std" };
import { arg, type Arg, type ShellArg } from "../common";
export type { Arg, ShellArg } from "../common";

export const metadata = {
	name: "autobuild-autotools",
	version: "0.0.0",
	tag: "autobuild-autotools/0.0.0",
};

export async function build(...args: tg.Args<Arg>) {
	const resolved = await arg(...args);
	const source = (await needsReconf(resolved.source))
		? await reconfigure(resolved.source, resolved)
		: resolved.source;
	return std.autotools.build({ developmentTools: true, ...resolved, source });
}

export default build;

export async function needsReconf(
	sourceArg: tg.Unresolved<tg.Directory>,
): Promise<boolean> {
	const source = await tg.resolve(sourceArg);
	const entries = await source.entries;
	function hasFile(name: string) {
		return entries.hasOwnProperty(name) && entries[name] instanceof tg.File;
	}
	return hasFile("configure.ac") && !hasFile("configure");
}

export async function reconfigure(
	source: tg.Unresolved<tg.Directory>,
	...args: tg.Args<Omit<Arg, "source">>
) {
	const options = await std.packages.applyArgs<Omit<Arg, "source">>(...args);
	const host = options.host ?? std.triple.host();
	const tools = options.bootstrap
		? null
		: std.cc.env({ build: options.build, host, developmentTools: true });
	return std.phases
		.run({
			...std.args.optional("bootstrap", options.bootstrap),
			...std.args.optional("sandbox", options.sandbox),
			env: std.env.compose(tools, options.env ?? null),
			phases: {
				prepare: tg`cp -R ${source} ${tg.output}
				chmod -R u+w ${tg.output}
				cd ${tg.output}`,
				configure: "autoreconf --install --verbose",
			},
		})
		.then(tg.Directory.expect);
}

export async function shell(...args: tg.Args<ShellArg>) {
	const { build, host } = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(std.cc.env({ build, host, developmentTools: true }));
}
