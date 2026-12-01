import * as libgpgError from "libgpg-error" with {
	source: "./libgpg-error.tg.ts",
};
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build"] },
	homepage: "https://www.gnupg.org/software/libassuan/",
	license: "LGPL-2.1-or-later",
	name: "libassuan",
	repository: "https://dev.gnupg.org/source/libassuan",
	version: "3.0.2",
	tag: "libassuan/3.0.2",
	provides: {
		headers: ["assuan.h"],
		libraries: ["assuan"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:d2931cdad266e633510f9970e1a2f346055e351bb19f9b78912475b8074c36f6";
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
					args: ["--disable-dependency-tracking", "--disable-doc"],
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
		libraries: std.assert.allLibraries(["assuan"], {
			runtimeDeps: [libgpgError.build()],
			staticlib: false,
		}),
	};
	return await std.assert.pkg(build, spec);
}
