import { libclang } from "llvm" with { source: "./llvm" };
import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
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

export type Arg = cargo.Arg & {
	config?: tg.File.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: cargo.ResolvedArg & Arg = await cargo.arg(
		{ source: source(), memory: { min: 4 * 1024 ** 3, max: 4 * 1024 ** 3 } },
		...args,
	);
	const output = await cargo.build(
		arg,
		std.args.optional("env", await bindgenEnv(arg)),
	);
	if (config === undefined) return output;

	const nu = await output.get("bin/nu").then(tg.File.expect);
	return tg.directory(output, {
		"bin/nu": std.wrap(nu, {
			args: ["--config", tg.file(config)],
			host: arg.target ?? arg.host,
		}),
	});
}

export default self;

/** Supply libclang for the libproc bindings on macOS when the caller has not provided it. */
async function bindgenEnv({ bootstrap, build, env }: cargo.ResolvedArg) {
	if (bootstrap || std.triple.os(build) !== "darwin") return;
	if (env && (await std.env.compose(env)).LIBCLANG_PATH !== undefined) return;
	return {
		LIBCLANG_PATH: tg.Mutation.setIfUnset(tg`${libclang({ host: build })}/lib`),
	};
}

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const options = { build: "aarch64-darwin", source: tg.directory() };
	const caller = await cargo.arg(options, {
		env: { LIBCLANG_PATH: "/caller/lib" },
	});
	tg.assert((await bindgenEnv(caller)) === undefined);
	const bootstrap = await cargo.arg(options, { bootstrap: true });
	tg.assert((await bindgenEnv(bootstrap)) === undefined);

	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
