import * as pcre2 from "pcre2" with { source: "./pcre2.tg.ts" };
import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://github.com/BurntSushi/ripgrep",
	license: "Unlicense",
	name: "ripgrep",
	repository: "https://github.com/BurntSushi/ripgrep",
	version: "16.0.0",
	tag: "ripgrep/16.0.0",
	provides: {
		binaries: ["rg"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:17e7a1a0db80ed9618a0963c7ae4aecb8fce25c70cf7ebed514daf2b38a0d153";
	const owner = "BurntSushi";
	const repo = name;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag: version,
	});
}

export function deps() {
	return std.deps({
		pcre2: pcre2.self,
	});
}

export type Arg = cargo.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: cargo.ResolvedArg & Arg = await cargo.arg(
		{ deps, source: source() },
		...args,
	);
	const enabled = await std.deps.enabled(deps, arg, "pcre2");
	const output = await cargo.build(arg, { features: enabled ? ["pcre2"] : [] });
	if (config === undefined) return output;

	const rg = await output.get("bin/rg").then(tg.File.expect);
	return tg.directory(output, {
		"bin/rg": std.wrap(rg, {
			env: { RIPGREP_CONFIG_PATH: tg.Mutation.setIfUnset(tg.file(config)) },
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
	const directory = await self({ config: "--ignore-case\n" });
	const executable = await directory.get("bin/rg").then(tg.File.expect);
	const input = tg.file("Tangram\n");
	await tg.run({ executable, args: ["--quiet", "tangram", input] }).sandbox();

	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
