import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://starship.rs/",
	license: "ISC",
	name: "starship",
	repository: "https://github.com/starship/starship",
	version: "1.28.0",
	tag: "starship/1.28.0",
	provides: { binaries: ["starship"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:e9446b85b4cccba158637bbd2b1106d80a85b129f5f3b86605993963174271be";
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner: "starship",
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

	const starship = await output.get("bin/starship").then(tg.File.expect);
	return tg.directory(output, {
		"bin/starship": std.wrap(starship, {
			env: { STARSHIP_CONFIG: tg.Mutation.setIfUnset(tg.file(config)) },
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
