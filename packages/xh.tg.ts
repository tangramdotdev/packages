import openssl from "openssl" with { source: "./openssl.tg.ts" };
import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://github.com/ducaale/xh",
	license: "MIT",
	name: "xh",
	repository: "https://github.com/ducaale/xh",
	version: "0.26.1",
	tag: "xh/0.26.1",
	provides: {
		binaries: ["xh"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:6c4822374d3b9bacfc50719ffb5653a32fd84344e50fd88b499ed8fc9e52198b";
	const owner = "ducaale";
	const repo = name;
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag,
	});
}

export type Arg = Omit<cargo.Arg, "deps"> & {
	config?: tg.Directory.Arg;
	nativeTls?: boolean;
};

export async function self(...args: tg.Args<Arg>) {
	const {
		config,
		nativeTls = true,
		...arg
	}: cargo.ResolvedArg & Arg = await cargo.arg({ source: source() }, ...args);
	const deps = nativeTls
		? std.deps({
				openssl: {
					build: openssl,
					kind: "runtime",
					when: { hostOs: "linux" },
				},
			})
		: undefined;

	const output = await cargo.build(
		{
			...std.args.optional("deps", deps),
			disableDefaultFeatures: nativeTls,
			features: nativeTls ? ["native-tls"] : [],
		},
		arg,
	);
	if (config === undefined) return output;

	const xh = await output.get("bin/xh").then(tg.File.expect);
	return tg.directory(output, {
		"bin/xh": std.wrap(xh, {
			env: {
				XH_CONFIG_DIR: tg.Mutation.setIfUnset(tg.directory(config)),
			},
			host: arg.target ?? arg.host,
		}),
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return std.assert.pkg<Arg>(self, spec, [{ nativeTls: false }, spec]);
}
