import * as libiconv from "libiconv" with { source: "./libiconv.tg.ts" };
import * as ncurses from "ncurses" with { source: "./ncurses.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.gnu.org/software/bash/",
	license: "GPL-3.0-or-later",
	name: "bash",
	repository: "https://git.savannah.gnu.org/git/bash.git",
	version: "5.3",
	tag: "bash/5.3",
	provides: {
		binaries: ["bash"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:0d5cd86965f869a26cf64f4b71be7b96f90a3ba8b3d74e27e8e9d9d5550f31ba";
	return std.download.fromGnu({ name, version, checksum });
}

export function deps() {
	return std.deps({
		libiconv: {
			build: libiconv.build,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
		ncurses: ncurses.build,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			deps,
			source: source(),
			env: { CFLAGS: tg.Mutation.suffix("-std=gnu17", " ") },
			phases: {
				configure: { args: ["--without-bash-malloc", "--with-curses"] },
			},
		},
		...args,
	);
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

/** Wrap a shebang'd bash script to use this package's bach as the interpreter.. */
export async function wrapScript(
	script: tg.File,
	host: string,
	env?: tg.Unresolved<std.env.Arg>,
) {
	const scriptMetadata = await std.file.executableMetadata(script);
	if (scriptMetadata?.format !== "shebang") {
		throw new Error("Expected a shebang sh or bash script");
	}
	const interpreter = tg.File.expect(
		await (await build({ host })).get("bin/bash"),
	);
	return std.wrap(script, {
		interpreter,
		...std.args.optional("env", env),
	});
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
