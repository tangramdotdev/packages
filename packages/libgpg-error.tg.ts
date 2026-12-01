import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build"] },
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

export async function test() {
	const spec: std.assert.PackageSpec = {
		...std.assert.defaultSpec(metadata),
		binaries: [],
	};
	return await std.assert.pkg(build, spec);
}
