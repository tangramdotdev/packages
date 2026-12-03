import * as ncurses from "ncurses" with { source: "./ncurses.tg.ts" };
import * as pcre2 from "pcre2" with { source: "./pcre2.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.zsh.org/",
	license: "https://sourceforge.net/p/zsh/code/ci/master/tree/LICENCE",
	name: "zsh",
	repository: "https://sourceforge.net/p/zsh/code/ci/master/tree/",
	version: "5.9.2",
	tag: "zsh/5.9.2",
	provides: {
		binaries: ["zsh"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const url = `https://sourceforge.net/projects/zsh/files/zsh/${version}/${name}-${version}.tar.xz/download`;
	const checksum =
		"sha256:36fa734374b44783582cec09bcd67822e2f992c779ec1624ab5596df078d2f81";
	return await std.download
		.extractArchive({ url, checksum })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		ncurses: ncurses.build,
		pcre2: pcre2.build,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export function build(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			deps,
			env: {
				// Necessary to get the `boolcodes` configure test to pass, preventing a build failure in the termcap module later when it attempts to use a conflicting type.
				CFLAGS: tg.Mutation.prefix(`-Wno-incompatible-pointer-types`, " "),
			},
			phases: {
				configure: {
					args: [
						"--enable-pcre",
						"--enable-multibyte",
						`--with-term-lib="tinfow ncursesw"`,
					],
				},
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
export async function wrapScript(script: tg.File) {
	const scriptMetadata = await std.file.executableMetadata(script);
	if (
		scriptMetadata?.format !== "shebang" ||
		!scriptMetadata.interpreter.includes("sh")
	) {
		throw new Error("Expected a shebang sh, bash, or zsh script");
	}
	const interpreter = tg.File.expect(await (await build()).get("bin/zsh"));
	return std.wrap(script, { interpreter });
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
