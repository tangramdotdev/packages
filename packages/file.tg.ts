import * as bzip2 from "bzip2" with { source: "./bzip2" };
import * as libseccomp from "libseccomp" with { source: "./libseccomp.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as xz from "xz" with { source: "./xz.tg.ts" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.darwinsys.com/file/",
	license: "https://github.com/file/file/blob/FILE5_48/COPYING",
	name: "file",
	repository: "https://github.com/file/file",
	version: "5.48",
	tag: "file/5.48",
	provides: {
		binaries: ["file"],
		headers: ["magic.h"],
		libraries: [{ name: "magic", staticlib: false, dylib: true }],
	},
};

export async function source() {
	const { name, version } = metadata;
	const extension = ".tar.gz";
	const checksum =
		"sha256:ed14656883b23a364b4057c05595d93252da9bc473d30106519519d0da141283";
	const base = `https://astron.com/pub/${name}`;
	return await std.download
		.extractArchive({ base, checksum, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		libseccomp: {
			build: libseccomp.build,
			kind: "runtime",
			when: { hostOs: "linux" },
		},
		zlib: zlib.build,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	const output = await std.autotools.build(
		{
			source: source(),
			deps,
			hardeningCFlags: false,
			phases: {
				configure: {
					args: ["--disable-dependency-tracking", "--disable-silent-rules"],
				},
			},
		},
		...args,
	);
	// Always set MAGIC when using `file`.
	const magic = tg.directory({
		"magic.mgc": tg.File.expect(await output.get("share/misc/magic.mgc")),
	});
	const rawFile = tg.File.expect(await output.get("bin/file"));
	const wrappedFile = std.wrap(rawFile, {
		env: {
			MAGIC: tg.Mutation.setIfUnset(tg`${magic}/magic.mgc`),
		},
		libraryPaths: [tg.Directory.expect(await output.get("lib"))],
	});
	return tg.directory(output, {
		"bin/file": wrappedFile,
	});
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	return await std.assert.pkg(build, {
		...std.assert.defaultSpec(metadata),
		libraries: [
			{
				name: "magic",
				staticlib: false,
				dylib: true,
				runtimeDeps: [
					zlib.build(),
					libseccomp.build(),
					xz.build(),
					bzip2.build(),
				],
			},
		],
	});
}
