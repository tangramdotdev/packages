import * as ncurses from "ncurses" with { source: "./ncurses.tg.ts" };
import * as pcre2 from "pcre2" with { source: "./pcre2.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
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
		ncurses: ncurses.self,
		pcre2: pcre2.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.Directory.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg(
		{
			source: source(),
			deps,
			env: {
				// Necessary to get the `boolcodes` configure test to pass, preventing a build failure in the termcap module later when it attempts to use a conflicting type.
				CFLAGS: tg.Mutation.prefix(`-Wno-incompatible-pointer-types`, " "),
			},
			phases: {
				configure: {
					body: {
						args: [
							"--enable-pcre",
							// The build environment supplies the PCRE2 search paths, so name the library instead of running `pcre2-config`.
							"PCRE_CONFIG=true",
							"LIBS=-lpcre2-8",
							"--enable-multibyte",
							`--with-term-lib="tinfow ncursesw"`,
						],
					},
					// Zsh only looks for modules in the build directory and ignores `MODULE_PATH` from the environment, so link them into the executable.
					post: `
						sed -i 's/link=dynamic/link=static/' config.modules
						make -C Src prep
					`,
				},
			},
		},
		...args,
	);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;
	const output = await std.autotools.build(arg);

	// Zsh looks for its functions in the build directory unless `FPATH` is set.
	const env: std.env.ArgObject = {
		FPATH: await tg.Mutation.suffix(
			tg`${output}/share/zsh/${metadata.version}/functions`,
			":",
		),
	};
	if (config !== undefined) {
		env.ZDOTDIR = await tg.Mutation.setIfUnset(tg.directory(config));
	}
	const zsh = std.wrap(output.get("bin/zsh").then(tg.File.expect), { env });
	return tg.directory(output, {
		"bin/zsh": zsh,
		[`bin/zsh-${metadata.version}`]: tg.symlink("zsh"),
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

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
	const interpreter = tg.File.expect(await (await self()).get("bin/zsh"));
	return std.wrap(script, { interpreter });
}

export async function test() {
	const configured = await self({
		config: {
			".zshenv": "greeting=hello\n",
			".zshrc": 'greeting+=" world"\n',
		},
	});
	const executable = await configured.get("bin/zsh").then(tg.File.expect);
	await tg
		.run({ executable, args: ["-ic", '[[ "$greeting" = "hello world" ]]'] })
		.sandbox();

	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(self, spec);

	// Check the modules and functions that an interactive shell needs.
	for (const directory of [self(), runtime()]) {
		const script = std.sh`
			zsh -fc '
				set -e
				zmodload zsh/zle zsh/complist zsh/zutil zsh/pcre
				[[ foobar =~ "^foo" ]]
				autoload -Uz compinit
				compinit -D
				(( \${#_comps} > 0 ))
			'
			touch ${tg.output}
		`;
		await std.build(script).env(directory);
	}
	return true;
}
