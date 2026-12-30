import { cargo } from "rust" with { source: "./rust" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://nexte.st",
	license: "Apache-2.0, MIT",
	name: "cargo-nextest",
	repository: "https://github.com/nextest-rs/nextest",
	version: "0.9.150",
	tag: "cargo-nextest/0.9.150",
	provides: {
		binaries: ["cargo-nextest"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:52daf837e45bf08815f1fa92202adb28d835c04b3e8f1fc9a2d1b47e2b6537c6";
	const owner = "nextest-rs";
	const repo = "nextest";
	const tag = `${name}-${version}`;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag,
	});
}

export type Arg = cargo.Arg & {
	config?: tg.File.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	// The repository is a workspace, so select the one member that produces the
	// binary. Its default features include `self-update`, which pulls in rustls
	// and ureq for a code path that can never run from a Tangram artifact.
	const { config, ...arg }: cargo.ResolvedArg & Arg = await cargo.arg(
		{
			disableDefaultFeatures: true,
			packages: [metadata.name],
			source: source(),
		},
		...args,
	);
	const output = await cargo.build(arg);
	if (config === undefined) return output;

	const cargoNextest = await output
		.get(`bin/${metadata.name}`)
		.then(tg.File.expect);
	return tg.directory(output, {
		[`bin/${metadata.name}`]: std.wrap(cargoNextest, {
			env: {
				NEXTEST_USER_CONFIG_FILE: tg.Mutation.setIfUnset(tg.file(config)),
			},
			host: arg.target ?? arg.host,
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
	const spec = {
		...std.assert.defaultSpec(metadata),
		// The binary is a cargo subcommand, so it reports its version under the
		// `nextest` subcommand rather than at the top level.
		binaries: std.assert.allBinaries(metadata.provides.binaries, {
			testArgs: ["nextest", "--version"],
			snapshot: metadata.version,
		}),
	};
	return await std.assert.pkg(self, spec);
}
