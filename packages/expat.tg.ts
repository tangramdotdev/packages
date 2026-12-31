import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://libexpat.github.io/",
	license: "MIT",
	name: "expat",
	repository: "https://github.com/libexpat/libexpat",
	version: "2.11.0",
	tag: "expat/2.11.0",
	provides: {
		binaries: ["xmlwf"],
		headers: ["expat.h", "expat_external.h"],
		libraries: ["expat"],
	},
};

export function source() {
	const { name, repository, version } = metadata;
	const checksum =
		"sha256:61e7614b602201c28a189dafee78f5bceaee192bbde46a930752ff09cf5542fa";
	const base = `${repository}/releases/download/R_${version.replaceAll(".", "_")}`;
	return std.download
		.extractArchive({ base, checksum, extension: ".tar.xz", name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = std.autotools.Arg;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			phases: {
				configure: {
					args: ["--without-docbook", "--without-examples", "--without-tests"],
				},
			},
		},
		...args,
	);
}

export default self;

export function test() {
	return std.assert.pkg(self, std.assert.defaultSpec(metadata));
}
