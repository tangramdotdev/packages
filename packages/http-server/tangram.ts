import * as nodejs from "nodejs" with { source: "../nodejs.tg.ts" };
import * as std from "std" with { source: "../std" };

import packageLock from "./package-lock.json" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://github.com/http-party/http-server",
	license: "MIT",
	name: "http-server",
	repository: "https://github.com/http-party/http-server",
	version: "14.1.1",
	tag: "http-server/14.1.1",
	provides: {
		binaries: ["http-server"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:55eabb10a644d593f447daa1872d29cdb4a231b32c86db75c7db96a3027e6564";
	const owner = "http-party";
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

export type Arg = std.args.BasePackageArg & {
	nodejs?: Omit<nodejs.Arg, "deps">;
};

export async function build(...args: tg.Args<Arg>) {
	const {
		build,
		host,
		nodejs: nodeArgs = {},
		source: source_,
	} = await std.packages.applyArgs<Arg>(...args);

	return nodejs.build(
		{
			build,
			host,
			source: source_ ?? source(),
			packageLock,
		},
		nodeArgs,
	);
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
