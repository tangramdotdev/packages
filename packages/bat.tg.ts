import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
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

export type Arg = cargo.Arg & {
	config?: tg.File.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: cargo.ResolvedArg & Arg = await cargo.arg(
		{ source: source() },
		...args,
	);
	const output = await cargo.build(arg);
	if (config === undefined) return output;

	const bat = await output.get("bin/bat").then(tg.File.expect);
	return tg.directory(output, {
		"bin/bat": std.wrap(bat, {
			env: { BAT_CONFIG_PATH: tg.Mutation.setIfUnset(tg.file(config)) },
			host: arg.target ?? arg.host,
		}),
	});
}

export default self;

export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));
	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
