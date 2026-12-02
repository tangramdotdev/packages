import * as help2man from "help2man" with { source: "./help2man.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as texinfo from "texinfo" with { source: "./texinfo.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://github.com/westes/flex",
	license: "https://github.com/westes/flex/tree/master?tab=License-1-ov-file",
	name: "flex",
	repository: "https://github.com/westes/flex",
	version: "2.6.4",
	tag: "flex/2.6.4",
	provides: {
		binaries: ["flex"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:e87aae032bf07c26f85ac0ed3250998c37621d95f8bd748b31f15b33c45ee995";
	const owner = "westes";
	const repo = name;
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "release",
		tag,
		version,
	});
}

export function deps() {
	return std.deps({
		help2man: { build: help2man.build, kind: "buildtime" },
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg({ source: source(), deps }, ...args);
	// texinfo.build returns a file, not a directory, so add it to env directly.
	const texinfoEnv = texinfo.build({
		build: arg.build,
		host: arg.build,
	});
	return std.autotools.build({
		...arg,
		env: std.env.arg(arg.env ?? null, texinfoEnv),
	});
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
