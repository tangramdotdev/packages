import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://just.systems/",
	license: "CC0-1.0",
	name: "just",
	repository: "https://github.com/casey/just",
	version: "1.59.0",
	tag: "just/1.59.0",
	provides: { binaries: ["just"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:20f876880851f1cc67fc7eb7589c7f7ccaa7612d827feac75797cf4a6ed729aa";
	const tag = version;
	return std.download.fromGithub({
		checksum,
		owner: "casey",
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
