import * as libgpgError from "libgpg-error" with {
	source: "./libgpg-error.tg.ts",
};
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build"] },
	homepage: "https://www.gnupg.org/software/libksba/",
	license: "LGPL-3.0-or-later OR GPL-2.0-or-later",
	name: "libksba",
	repository: "https://dev.gnupg.org/source/libksba",
	version: "1.9.1",
	tag: "libksba/1.9.1",
	provides: {
		headers: ["ksba.h"],
		libraries: ["ksba"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:9afdd398b4a076735e1e7fd29c7f6e7670b6c382aee2d3a55aa937b283f43e5b";
	const extension = ".tar.bz2";
	const base = `https://www.gnupg.org/ftp/gcrypt/${name}`;
	return std.download
		.extractArchive({ base, checksum, name, extension, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		libgpgError: { build: libgpgError.build, kind: "full" },
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export function build(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			deps,
			phases: {
				configure: {
					args: ["--disable-dependency-tracking"],
				},
			},
		},
		...args,
	);
}

export default build;

export async function test() {
	const spec: std.assert.PackageSpec = {
		...std.assert.defaultSpec(metadata),
		// The header includes gpg-error.h, which the header check cannot find because it compiles with this package alone.
		headers: [],
		libraries: std.assert.allLibraries(["ksba"], {
			runtimeDeps: [libgpgError.build()],
			staticlib: false,
		}),
	};
	return await std.assert.pkg(build, spec);
}
