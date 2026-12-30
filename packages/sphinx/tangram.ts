import * as std from "std" with { source: "../std" };

import * as python from "python" with { source: "../python" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.sphinx-doc.org/en/master/",
	license: "BSD-2-Clause",
	name: "sphinx",
	repository: "https://github.com/sphinx-doc/sphinx",
	run: "sphinx-build",
	version: "9.1.0",
	tag: "sphinx/9.1.0",
	provides: {
		binaries: [
			"sphinx-apidoc",
			"sphinx-autogen",
			"sphinx-build",
			"sphinx-quickstart",
		],
	},
};

// Generated using pip-tools/pip-compile: https://pypi.org/project/pip-tools
import requirements from "./requirements.txt" with { type: "file" };

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:fc64c3d18fe9614fec5dddb3eff0b74c5f0a73ff244e03e129d7d8862ac00815";
	const owner = "sphinx-doc";
	const repo = name;
	const tag = `v${version}`;
	return std.download.fromGithub({
		owner,
		repo,
		tag,
		checksum,
		source: "tag",
	});
}

export type Arg = std.args.BasePackageArg & {
	config?: tg.Directory.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	const {
		config,
		source: source_,
		...options
	} = await std.packages.applyArgs<Arg>(...args);
	const output = await python.build({
		...options,
		source: source_ ?? source(),
		python: { requirements },
	});
	if (config === undefined) return output;

	const sphinxBuild = await output
		.get(`bin/${metadata.run}`)
		.then(tg.File.expect);
	return tg.directory(output, {
		[`bin/${metadata.run}`]: std.wrap(sphinxBuild, {
			args: ["-c", tg.directory(config)],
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
