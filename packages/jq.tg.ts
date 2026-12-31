import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://jqlang.github.io/jq/",
	name: "jq",
	license: "https://github.com/jqlang/jq?tab=License-1-ov-file#readme",
	repository: "https://github.com/jqlang/jq",
	version: "1.8.2",
	tag: "jq/1.8.2",
	provides: {
		binaries: ["jq"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af";
	const extension = ".tar.gz";
	const base = `https://github.com/stedolan/${name}/releases/download/${name}-${version}`;
	return await std.download
		.extractArchive({ checksum, base, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = std.autotools.Arg & {
	regex?: boolean;
};

export async function self(...args: tg.Args<Arg>) {
	const { regex = true, ...arg }: std.autotools.ResolvedArg & Arg =
		await std.autotools.arg({ source: source() }, ...args);

	return std.autotools.build(
		{
			env: { CFLAGS: tg.Mutation.suffix("-std=gnu17", " ") },
			phases: {
				configure: {
					args: [
						regex ? "--with-oniguruma=builtin" : "--without-oniguruma",
						"--disable-maintainer-mode",
					],
				},
			},
		},
		arg,
	);
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export function test() {
	const regex = {
		name: "jq",
		testArgs: ["-n", `'"jq" | try test("^j") catch false'`],
	};
	return std.assert.pkg(
		self,
		{
			binaries: [
				std.assert.displaysVersion("jq", metadata.version),
				{ ...regex, snapshot: "true" },
			],
		},
		[{ regex: false }, { binaries: [{ ...regex, snapshot: "false" }] }],
	);
}
