import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build"] },
	homepage: "https://www.gnupg.org/software/npth/",
	license: "LGPL-2.1-or-later",
	name: "npth",
	repository: "https://dev.gnupg.org/source/npth",
	version: "1.8",
	tag: "npth/1.8",
	provides: {
		binaries: ["npth-config"],
		headers: ["npth.h"],
		libraries: [{ name: "npth", staticlib: false }],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:8bd24b4f23a3065d6e5b26e98aba9ce783ea4fd781069c1b35d149694e90ca3e";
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
						"--disable-tests",
						"--enable-install-npth-config",
					],
				},
			},
		},
		...args,
	);
}

export default build;

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
