import { libclang } from "llvm" with { source: "./llvm" };
import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.nushell.sh/",
	license: "MIT",
	name: "nushell",
	repository: "https://github.com/nushell/nushell",
	version: "0.117.0",
	tag: "nushell/0.117.0",
	provides: {
		binaries: ["nu"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:ccb5640f8f88b48787c946daf87a349972b939c2edbc5a3b4ca6fc0921bddd6b";
	const owner = name;
	const repo = name;
	const tag = version;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag,
	});
}

export type Arg = cargo.Arg;

export async function build(...args: tg.Args<Arg>) {
	const arg = await cargo.arg({ source: source() }, ...args);
	// On macOS, the `libproc` dependency generates its bindings with `bindgen`, which locates libclang through `LIBCLANG_PATH`.
	const env =
		!arg.bootstrap && std.triple.os(arg.build) === "darwin"
			? { LIBCLANG_PATH: tg`${await libclang({ host: arg.build })}/lib` }
			: undefined;
	return cargo.build(arg, std.args.optional("env", env));
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
