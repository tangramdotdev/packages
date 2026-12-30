import * as poetry from "poetry" with { source: "../poetry" };
import * as std from "std" with { source: "../std" };
import untokenizeModule from "./untokenize.py" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://pypi.org/project/docformatter/",
	name: "docformatter",
	license: "MIT",
	repository: "https://github.com/PyCQA/docformatter",
	version: "1.7.8",
	tag: "docformatter/1.7.8",
	provides: {
		binaries: ["docformatter"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:96627a39134bc6e1811f534ff19806572aa1888da1d029b45c11854478eebd1a";
	const owner = "PyCQA";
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

export type Arg = {
	config?: tg.File.Arg;
	build?: string;
	host?: string;
	source?: tg.Directory;
};

export async function self(...args: tg.Args<Arg>) {
	const {
		build,
		config,
		host,
		source: source_,
	} = await std.packages.applyArgs<Arg>(...args);

	// Exclude untokenize from pip requirements - it can't build on Python 3.14.
	// Vendor it as a pure Python module instead.
	const output = await poetry.build({
		build,
		source: source_ ?? (await source()),
		host,
		exclude: ["untokenize"],
		sitePackages: { "untokenize.py": untokenizeModule },
	});
	if (config === undefined) return output;

	const docformatter = await output
		.get("bin/docformatter")
		.then(tg.File.expect);
	return tg.directory(output, {
		"bin/docformatter": std.wrap(docformatter, {
			args: [
				"--config",
				tg`${tg.directory({ "pyproject.toml": tg.file(config) })}/pyproject.toml`,
			],
			host,
		}),
	});
}

export default self;

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
