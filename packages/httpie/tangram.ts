import * as python from "python" with { source: "../python" };
import * as std from "std" with { source: "../std" };

import requirements from "./requirements.txt" with { type: "file" };
import pyprojectToml from "./pyproject.toml" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://httpie.io",
	license: "BSD-3-Clause",
	name: "httpie",
	repository: "https://github.com/httpie/cli",
	run: "http",
	version: "3.2.4",
	tag: "httpie/3.2.4",
	provides: {
		binaries: ["http", "https", "httpie"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:b185cd8d81325f97c773582e50f1c5e047c2d8575b53d676469c9daf2a52f341";
	const owner = name;
	const repo = "cli";
	const tag = version;

	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag,
	});
}

export type Arg = std.args.Execution & {
	config?: tg.Directory.Arg;
	build?: string;
	python?: python.BuildArg;
	host?: string;
	source?: tg.Directory;
};

export async function self(...args: tg.Args<Arg>) {
	const {
		config,
		python: overrides = {},
		source: source_,
		...options
	} = await std.packages.applyArgs<Arg>(...args);
	const output = await python.build(
		{
			...options,
			source: source_ ?? source(),
			pyprojectToml,
			python: { requirements },
		},
		overrides,
	);
	if (config === undefined) return output;

	const directory = tg.directory(config);
	const bin: Record<string, tg.Unresolved<tg.File>> = {};
	for (const name of metadata.provides.binaries) {
		const binary = await output.get(`bin/${name}`).then(tg.File.expect);
		bin[name] = std.wrap(binary, {
			env: { HTTPIE_CONFIG_DIR: tg.Mutation.setIfUnset(directory) },
			host: options.host,
		});
	}
	return tg.directory(output, { bin });
}

export default self;

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
