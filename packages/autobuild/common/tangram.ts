import * as std from "std" with { source: "../../std" };

export const metadata = {
	name: "autobuild-common",
	version: "0.0.0",
	tag: "autobuild-common/0.0.0",
};

export type Arg = std.args.Execution & {
	build?: string;
	env?: std.env.Arg;
	host?: string;
	run?: string;
	source: tg.Directory;
};

export type ShellArg = { build?: string; host?: string };

/** Resolve the source and environment before preparing a project. */
export async function arg(...args: tg.Args<Arg>) {
	const options = await std.packages.applyArgs<Arg>(...args);
	tg.assert(options.source, "provide a source directory");
	return options;
}

/** Use the selected interpreter or resolve it from the host when the script runs. */
export async function wrapScripts(
	extension: string,
	name: string,
	interpreter: (arg: { host: string }) => tg.Unresolved<tg.Directory>,
	...args: tg.Args<Arg>
) {
	const { bootstrap, build, env, run, source } = await arg(...args);
	const tools = await std.env.compose(
		bootstrap ? null : interpreter({ host: build }),
		env ?? null,
	);
	const runtime = await std.env.whichArtifact({ env: tools, name });
	let output = source;
	for await (const [path, file] of source) {
		if (!path.endsWith(extension) || !(file instanceof tg.File)) continue;
		const script = runtime
			? std.wrap(file, {
					interpreter: tg.symlink(tg`${runtime}/bin/${name}`),
					...std.args.optional("env", env),
				})
			: tg.file(
					`#!/usr/bin/env ${name}\n${(await file.text).replace(/^#![^\n]*\n?/, "")}`,
					{ executable: true },
				);
		output = await tg.directory(output, { [path]: script });
	}
	if (
		run !== undefined &&
		run.endsWith(extension) &&
		!run.includes("/") &&
		(await source.entries)[run] instanceof tg.File
	) {
		const bin = await output.tryGet("bin");
		tg.assert(
			!bin || (bin instanceof tg.Directory && !(run in (await bin.entries))),
			"the script conflicts with an existing bin entry",
		);
		output = await tg.directory(output, {
			[`bin/${run}`]: tg.symlink(`../${run}`),
		});
	}
	return std.directory.withRun(output, run);
}
