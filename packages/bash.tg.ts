import * as libiconv from "libiconv" with { source: "./libiconv.tg.ts" };
import * as ncurses from "ncurses" with { source: "./ncurses.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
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
			build: libiconv.self,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
		ncurses: ncurses.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg(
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
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;
	const output = await std.autotools.build(arg);
	if (config === undefined) return output;

	const bash = await output.get("bin/bash").then(tg.File.expect);
	return tg.directory(output, {
		"bin/bash": std.wrap(bash, {
			args: ["--rcfile", tg.file(config)],
			host: arg.host,
		}),
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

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
		await (await self({ host })).get("bin/bash"),
	);
	return std.wrap(script, {
		interpreter,
		...std.args.optional("env", env),
	});
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
