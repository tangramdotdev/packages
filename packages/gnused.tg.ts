import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.gnu.org/software/sed/",
	license: "GPL-2.0-or-later",
	name: "sed",
	repository: "https://git.savannah.gnu.org/cgit/sed.git",
	version: "4.10",
	tag: "gnused/4.10",
	provides: {
		binaries: ["sed"],
	},
};

function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:b8e72182b2ec96a3574e2998c47b7aaa64cc20ce000d8e9ac313cc07cecf28c7";
	return std.download.fromGnu({
		name,
		version,
		checksum,
		compression: "xz",
	});
}

export type Arg = std.autotools.Arg;

export function build(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			phases: {
				configure: { args: ["--disable-dependency-tracking"] },
			},
		},
		...args,
	);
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
