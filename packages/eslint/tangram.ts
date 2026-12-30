import * as node from "nodejs" with { source: "../nodejs.tg.ts" };
import * as std from "std" with { source: "../std" };

import packageLock from "./package-lock.json" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://eslint.org",
	license: "MIT",
	name: "eslint",
	repository: "https://github.com/eslint/eslint",
	version: "10.7.0",
	tag: "eslint/10.7.0",
	provides: {
		binaries: ["eslint"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:be765b80bdb3537132aac8dfd9c62db0d2de11fb5eea7a941ce80b8aaa32b4bd";
	const owner = name;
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

export type Arg = std.args.Execution & {
	config?: tg.File.Arg;
	env?: std.env.Arg;
	host?: string;
	nodejs?: Omit<node.Arg, "deps">;
	source?: tg.Directory;
};

export async function self(...args: tg.Args<Arg>) {
	const {
		config,
		nodejs = {},
		source: source_,
		...options
	} = await std.packages.applyArgs<Arg>(...args);
	const output = await node.build(
		{ ...options, source: source_ ?? source(), packageLock },
		nodejs,
	);
	if (config === undefined) return output;

	const eslint = await output.get("bin/eslint").then(tg.File.expect);
	return tg.directory(output, {
		"bin/eslint": std.wrap(eslint, {
			args: [
				"--config",
				tg`${tg.directory({ "eslint.config.mjs": tg.file(config) })}/eslint.config.mjs`,
			],
			host: options.host,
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
	return await std.assert.pkg(self, spec);
}
