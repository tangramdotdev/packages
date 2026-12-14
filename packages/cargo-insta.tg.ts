import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://insta.rs/",
	license: "Apache-2.0",
	name: "cargo-insta",
	repository: "https://github.com/mitsuhiko/insta",
	version: "1.49.0",
	tag: "cargo-insta/1.49.0",
	provides: { binaries: ["cargo-insta"] },
};

export function source() {
	const { version } = metadata;
	const checksum =
		"sha256:4115f605a25f73bcf5bfda09b4992c03b6c37087f618b4afddcc43e23753b363";
	const tag = version;
	return std.download.fromGithub({
		checksum,
		owner: "mitsuhiko",
		repo: "insta",
		source: "tag",
		tag,
	});
}

export type Arg = cargo.Arg;

export function build(...args: tg.Args<Arg>) {
	return cargo.build({ packages: [metadata.name], source: source() }, ...args);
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
