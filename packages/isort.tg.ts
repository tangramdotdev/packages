import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://pycqa.github.io/isort/",
	license: "MIT",
	name: "isort",
	repository: "https://github.com/PyCQA/isort",
	version: "8.0.1",
	tag: "isort/8.0.1",
	provides: {
		binaries: ["isort"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:7693717d79f0f85057c6fbfd576699547644b535a06aba57d512a30838a6ba2e";
	const owner = "PyCQA";
	const repo = name;
	const tag = version;

	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag,
	});
}

export type Arg = std.args.BasePackageArg & {
	config?: tg.File.Arg;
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
		version: metadata.version,
	});
	if (config === undefined) return output;

	const isort = await output.get("bin/isort").then(tg.File.expect);
	return tg.directory(output, {
		"bin/isort": std.wrap(isort, {
			args: [
				"--settings-path",
				tg`${tg.directory({ ".isort.cfg": tg.file(config) })}/.isort.cfg`,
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
