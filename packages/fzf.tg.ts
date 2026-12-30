import * as go from "go" with { source: "./go.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://junegunn.github.io/fzf/",
	license: "MIT",
	name: "fzf",
	repository: "https://github.com/junegunn/fzf",
	version: "0.74.5",
	tag: "fzf/0.74.5",
	provides: {
		binaries: ["fzf"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:5529d08897b85ae773695787c811ff9c9eeee32419c8a297fa1dbe586ed0a27e";
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner: "junegunn",
		repo: name,
		source: "tag",
		tag,
	});
}

export type Arg = go.Arg & {
	config?: tg.File.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: go.ResolvedArg & Arg = await go.arg(
		{ source: source() },
		...args,
	);
	const output = await go.build(arg);
	if (config === undefined) return output;

	const fzf = await output.get("bin/fzf").then(tg.File.expect);
	return tg.directory(output, {
		"bin/fzf": std.wrap(fzf, {
			env: { FZF_DEFAULT_OPTS_FILE: tg.Mutation.setIfUnset(tg.file(config)) },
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
	const majorMinor = metadata.version.split(".").slice(0, 2).join(".");
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.allBinaries(metadata.provides.binaries, {
			snapshot: majorMinor,
		}),
	};
	return await std.assert.pkg(self, spec);
}
