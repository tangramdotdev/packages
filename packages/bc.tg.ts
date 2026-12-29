import * as std from "std" with { source: "./std" };
import preserveDependencies from "./bc-preserve-dependencies.patch" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://github.com/gavinhoward/bc",
	name: "bc",
	license: "BSD-2-Clause",
	repository: "https://github.com/gavinhoward/bc",
	run: "bc",
	version: "7.1.0",
	tag: "bc/7.1.0",
	provides: {
		binaries: ["bc", "dc"],
	},
};

async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:1f13663ba0f2435b684321714a4d0b9fff32bb951fc78dc7424cd69bba5c0d3a";
	const tag = version;
	const owner = "gavinhoward";
	const repo = name;
	return std.download
		.fromGithub({
			checksum,
			compression: "xz",
			owner,
			repo,
			tag,
			source: "release",
			version,
		})
		.then(tg.Directory.expect)
		.then((source) => std.patch(source, preserveDependencies));
}

export type Arg = std.autotools.Arg;

export async function self(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
			buildInTree: true,
			opt: "3",
			env: { CFLAGS: tg.Mutation.suffix("-std=gnu17", " ") },
			phases: {
				configure: { args: ["--disable-nls", "--opt=3"] },
			},
		},
		...args,
	);
	// On Darwin, add _DARWIN_C_SOURCE define.
	const ccCommand =
		std.triple.os(arg.build) === "darwin" ? "cc -D_DARWIN_C_SOURCE" : "cc";
	const env = std.env.arg(arg.env ?? null, {
		CC: tg.Mutation.setIfUnset(ccCommand),
	});
	return std.autotools.build({ ...arg, env });
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(self, spec);

	// The same executable selects the calculator by its invocation name.
	return std.assert.pkg(runtime, {
		binaries: [
			{ name: "bc", testArgs: ["-e", "'6 * 7'"], snapshot: "42" },
			{ name: "dc", testArgs: ["-e", "'6 7 * p'"], snapshot: "42" },
		],
	});
}
