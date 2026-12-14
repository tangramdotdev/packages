import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://bottom.pages.dev/",
	license: "MIT",
	name: "bottom",
	repository: "https://github.com/ClementTsang/bottom",
	version: "0.15.0",
	tag: "bottom/0.15.0",
	provides: { binaries: ["btm"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:9b38fd551ef9e67bb8dc09a658e7c9594913fc5c43154f264d5b776416ad1c4d";
	const tag = version;
	return std.download.fromGithub({
		checksum,
		owner: "ClementTsang",
		repo: name,
		source: "tag",
		tag,
	});
}

export type Arg = cargo.Arg;

export function build(...args: tg.Args<Arg>) {
	return cargo.build({ source: source() }, ...args);
}

export default build;

export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));
	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
