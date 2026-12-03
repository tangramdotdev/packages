import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.gnupg.org/software/libgpg-error/",
	license: "LGPL-2.1-or-later",
	name: "libgpg-error",
	repository: "https://dev.gnupg.org/source/libgpg-error",
	version: "1.61",
	tag: "libgpg-error/1.61",
	provides: {
		binaries: ["gpgrt-config"],
		headers: ["gpg-error.h", "gpgrt.h"],
		libraries: [{ name: "gpg-error", staticlib: false }],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:7a85413f2bc354f4f8aa832b718af122e48965e9e0eb9012ee659c13c6385c93";
	const extension = ".tar.bz2";
	const base = `https://www.gnupg.org/ftp/gcrypt/${name}`;
	return std.download
		.extractArchive({ base, checksum, name, extension, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = std.autotools.Arg;

export function build(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			phases: {
				configure: {
					args: [
						"--disable-dependency-tracking",
						"--disable-doc",
						"--disable-nls",
						"--disable-tests",
						"--enable-install-gpg-error-config",
					],
				},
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
	const spec: std.assert.PackageSpec = {
		...std.assert.defaultSpec(metadata),
		binaries: [],
	};
	return await std.assert.pkg(build, spec);
}
