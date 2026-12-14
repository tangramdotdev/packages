import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build"] },
	homepage: "https://github.com/mvdan/sh",
	license: "BSD-3-Clause",
	name: "shfmt",
	repository: "https://github.com/mvdan/sh",
	version: "3.15.0",
	tag: "shfmt/3.15.0",
	provides: { binaries: ["shfmt"] },
};

export type Arg = { host?: string };

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.packages.applyArgs<Arg>(...args);
	const host = std.triple.archAndOs(arg.host ?? std.triple.host());
	const checksum = checksums[host];
	tg.assert(checksum, `unsupported host ${host}`);
	const { repository, version } = metadata;

	const arch = std.triple.arch(host) === "aarch64" ? "arm64" : "amd64";
	const url = `${repository}/releases/download/v${version}/shfmt_v${version}_${std.triple.os(host)}_${arch}`;
	const contents = await std.download({ checksum, url }).then(tg.Blob.expect);
	const executable = await tg.file({ contents, executable: true });
	return tg.directory({ "bin/shfmt": executable });
}

export default build;

const checksums: Record<string, tg.Checksum> = {
	"aarch64-darwin":
		"sha256:f47c095e05b61181986ae2043ff5025b6b7232ac194a75f519ab3f8e364653a9",
	"aarch64-linux":
		"sha256:80d76b688845a088c186a33842ab92678de473535e8c4a52a8777d0c69bd435a",
	"x86_64-darwin":
		"sha256:443074cbeda9421d3733e33f2600f918f92a0e3386dfd012379a7c933f06e89d",
	"x86_64-linux":
		"sha256:f2492d84c0608cccadabf7b1f94f0b669352f17c5d19ecac5f1418b6835f5e41",
};

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
