import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://eza.rocks/",
	license: "EUPL-1.2",
	name: "eza",
	repository: "https://github.com/eza-community/eza",
	version: "0.23.5",
	tag: "eza/0.23.5",
	provides: { binaries: ["eza"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:bbf179f2611c904014431740b559e8055276c12fcf978a7e31c271663548337f";
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner: "eza-community",
		repo: name,
		source: "tag",
		tag,
	});
}

export function deps() {
	return std.deps({ zlib: zlib.self });
}

export type Arg = cargo.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.Directory.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: cargo.ResolvedArg & Arg = await cargo.arg(
		{ deps, source: source() },
		...args,
	);
	const output = await cargo.build(arg);
	if (config === undefined) return output;

	const eza = await output.get("bin/eza").then(tg.File.expect);
	return tg.directory(output, {
		"bin/eza": std.wrap(eza, {
			env: {
				EZA_CONFIG_DIR: tg.Mutation.setIfUnset(tg.directory(config)),
			},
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
