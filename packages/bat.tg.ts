import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://github.com/sharkdp/bat",
	license: "MIT OR Apache-2.0",
	name: "bat",
	repository: "https://github.com/sharkdp/bat",
	version: "0.27.0",
	tag: "bat/0.27.0",
	provides: { binaries: ["bat"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:e7da57c30a7bf3c731bbc95d0be29ef14bab9e26ef8f0871df8ccaee241678dc";
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner: "sharkdp",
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
