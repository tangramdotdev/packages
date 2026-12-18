import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.gnu.org/software/diffutils/",
	license: "GPL-3.0-or-later",
	name: "diffutils",
	repository: "https://git.savannah.gnu.org/cgit/diffutils.git",
	run: "diff",
	version: "3.12",
	tag: "diffutils/3.12",
	provides: {
		binaries: ["cmp", "diff", "diff3"],
	},
};

function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:7c8b7f9fc8609141fdea9cece85249d308624391ff61dedaf528fcb337727dfd";
	return std.download.fromGnu({
		name,
		version,
		checksum,
		compression: "xz",
	});
}

export type Arg = std.autotools.Arg;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build({ source: source() }, ...args);
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
