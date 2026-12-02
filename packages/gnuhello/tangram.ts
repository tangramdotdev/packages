import * as gettext from "gettext" with { source: "../gettext" };
import * as libiconv from "libiconv" with { source: "../libiconv.tg.ts" };
import * as std from "std" with { source: "../std" };
import c23ConstGenericPatch from "./c23-const-generic.patch" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.gnu.org/software/hello/",
	license: "GPL-3.0-or-later",
	name: "hello",
	repository: "https://git.savannah.gnu.org/cgit/hello.git",
	version: "2.12.2",
	tag: "gnuhello/2.12.2",
	provides: {
		binaries: ["hello"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:5a9a996dc292cc24dcf411cee87e92f6aae5b8d13bd9c6819b4c7a9dce0818ab";
	const source = std.download.fromGnu({ name, version, checksum });
	// GNU Hello 2.12.2 bundles a gnulib snapshot that predates the glibc 2.43
	// C23 _Generic fix (gnulib commit df17f4f3, Nov 2025). Parenthesize
	// function names in gnulib replacement headers to prevent macro expansion.
	return std.patch(source, c23ConstGenericPatch);
}

export function deps() {
	return std.deps({
		gettext: { build: gettext.build, kind: "buildtime" },
		libiconv: {
			build: libiconv.build,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export function build(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			deps,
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
