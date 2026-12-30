import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://github.com/tealdeer-rs/tealdeer",
	license: "MIT OR Apache-2.0",
	name: "tealdeer",
	repository: "https://github.com/tealdeer-rs/tealdeer",
	version: "1.9.1",
	tag: "tealdeer/1.9.1",
	provides: { binaries: ["tldr"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:78e7dbfcc2c8975c143a9746b073a3af875cdee72819bc383fbd411bae2c553c";
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner: "tealdeer-rs",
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

	const tldr = await output.get("bin/tldr").then(tg.File.expect);
	return tg.directory(output, {
		"bin/tldr": std.wrap(tldr, {
			args: ["--config-path", tg.file(config)],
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
